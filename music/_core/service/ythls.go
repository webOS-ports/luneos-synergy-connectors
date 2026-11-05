package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// /ythls: the HLS of a YouTube video for the Videos app, cut down to what the phone
// plays.
//
// The VISIONOS player response has no progressive H.264 file, but it does carry an
// hlsManifestUrl (measured 2026-11-05, see itPlayerClients): a master playlist on
// manifest.googlevideo.com whose #EXT-X-STREAM-INF variants are video only (MPEG-TS,
// avc1 at 144p-1080p, and for on-demand videos also VP9 up to 2160p), each naming an
// AUDIO group of #EXT-X-MEDIA AAC renditions (HE-AAC "233", AAC-LC "234"), plus WebVTT
// caption renditions for on-demand videos. Every URI in it is absolute. A variant
// playlist on its own therefore plays without sound, and the master as it is lets the
// player pick a VP9 or a 1080p variant the decoder cannot or should not take.
//
// So resolveVideo answers http://127.0.0.1:8730/ythls?id=<videoId>&h=<maxHeight>, and
// this handler serves the master with only the avc1 variants no taller than h (those
// with AAC audio, where there are any), the audio renditions they name, and no caption
// or I-frame playlists; any relative URI is made absolute, as the playlist is no longer
// served from googlevideo. The variant and segment playlists are fetched by the player
// from googlevideo itself. The master's URL is the one resolveVideo resolved (cached);
// when googlevideo refuses it (403/404/410, an expired URL) the video is resolved again,
// once, as /ytstream does for audio.
//
// GET /ythls?id=<videoId>[&h=<maxHeight>]. No CORS: only players on this device use it.

// ytHLSMaxHeight is the tallest picture resolveVideo hands out.
const ytHLSMaxHeight = 720

// ytHLSHTTP fetches HLS playlists; ytStreamUA goes with every request.
var ytHLSHTTP = &http.Client{Timeout: 20 * time.Second}

func ytHLSProxyURL(videoID string, maxHeight int) string {
	return "http://127.0.0.1:8730/ythls?id=" + url.QueryEscape(videoID) + "&h=" + strconv.Itoa(maxHeight)
}

// ---- resolved master cache ----

type ytHLSMaster struct {
	url  string
	live bool
	at   time.Time
}

var (
	ytHLSMu      sync.Mutex
	ytHLSMasters = map[string]ytHLSMaster{}
)

func ytHLSPut(id, u string, live bool) {
	ytHLSMu.Lock()
	defer ytHLSMu.Unlock()
	if len(ytHLSMasters) >= 32 {
		ytHLSMasters = map[string]ytHLSMaster{}
	}
	ytHLSMasters[id] = ytHLSMaster{url: u, live: live, at: time.Now()}
}

func ytHLSGet(id string) (ytHLSMaster, bool) {
	ytHLSMu.Lock()
	defer ytHLSMu.Unlock()
	m, ok := ytHLSMasters[id]
	if !ok || time.Since(m.at) > ytResolvedTTL {
		return ytHLSMaster{}, false
	}
	return m, true
}

// ---- master playlist ----

// hlsVariant is one #EXT-X-STREAM-INF of a master playlist.
type hlsVariant struct {
	inf       string // the tag line
	uri       string // absolute
	codecs    string
	height    int
	bandwidth int
	audio     string // AUDIO group id
}

// hlsAttr returns the value of key in an attribute list ("A=1,B=\"x,y\""), unquoted.
func hlsAttr(line, key string) string {
	_, list, ok := strings.Cut(line, ":")
	if !ok {
		return ""
	}
	for list != "" {
		k, rest, ok := strings.Cut(list, "=")
		if !ok {
			return ""
		}
		var v string
		if strings.HasPrefix(rest, "\"") {
			end := strings.IndexByte(rest[1:], '"')
			if end < 0 {
				return ""
			}
			v, rest = rest[1:1+end], rest[2+end:]
		} else if i := strings.IndexByte(rest, ','); i >= 0 {
			v, rest = rest[:i], rest[i:]
		} else {
			v, rest = rest, ""
		}
		if strings.TrimSpace(k) == key {
			return v
		}
		list = strings.TrimPrefix(rest, ",")
	}
	return ""
}

// hlsDropAttr removes key=... from a tag line's attribute list.
func hlsDropAttr(line, key string) string {
	tag, list, ok := strings.Cut(line, ":")
	if !ok {
		return line
	}
	var keep []string
	for list != "" {
		k, rest, ok := strings.Cut(list, "=")
		if !ok {
			break
		}
		var v string
		if strings.HasPrefix(rest, "\"") {
			end := strings.IndexByte(rest[1:], '"')
			if end < 0 {
				return line
			}
			v, rest = rest[:2+end], rest[2+end:]
		} else if i := strings.IndexByte(rest, ','); i >= 0 {
			v, rest = rest[:i], rest[i:]
		} else {
			v, rest = rest, ""
		}
		if strings.TrimSpace(k) != key {
			keep = append(keep, k+"="+v)
		}
		list = strings.TrimPrefix(rest, ",")
	}
	return tag + ":" + strings.Join(keep, ",")
}

// hlsAbs resolves ref against base; "" when it is not an http(s) link.
func hlsAbs(base *url.URL, ref string) string {
	u, err := base.Parse(strings.TrimSpace(ref))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return u.String()
}

// hlsH264 says whether a CODECS list is H.264 video and nothing the phone cannot decode.
func hlsH264(codecs string) bool {
	has := false
	for _, c := range strings.Split(codecs, ",") {
		c = strings.ToLower(strings.TrimSpace(c))
		switch {
		case strings.HasPrefix(c, "avc1"), strings.HasPrefix(c, "avc3"):
			has = true
		case strings.HasPrefix(c, "mp4a"), c == "":
		default: // vp09, av01, hvc1/hev1, ac-3, ...
			return false
		}
	}
	return has
}

// hlsParseMaster splits a master playlist into its variants (with absolute URIs), its
// #EXT-X-MEDIA lines and its other tags, leaving out I-frame playlists and session data.
func hlsParseMaster(body, masterURL string) ([]hlsVariant, []string, []string, error) {
	base, err := url.Parse(masterURL)
	if err != nil {
		return nil, nil, nil, err
	}
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "#EXTM3U" {
		return nil, nil, nil, fmt.Errorf("not an HLS playlist")
	}
	var variants []hlsVariant
	var media, other []string
	for i := 1; i < len(lines); i++ {
		l := strings.TrimSpace(lines[i])
		switch {
		case l == "":
		case strings.HasPrefix(l, "#EXT-X-STREAM-INF:"):
			uri := ""
			for i+1 < len(lines) {
				n := strings.TrimSpace(lines[i+1])
				if strings.HasPrefix(n, "#EXT") {
					break // the next tag: this variant has no URI
				}
				i++
				if n != "" && !strings.HasPrefix(n, "#") {
					uri = n
					break
				}
			}
			if uri == "" {
				continue // a variant with no URI line
			}
			v := hlsVariant{inf: l, uri: hlsAbs(base, uri), codecs: hlsAttr(l, "CODECS"), audio: hlsAttr(l, "AUDIO")}
			if r := hlsAttr(l, "RESOLUTION"); r != "" {
				_, hs, _ := strings.Cut(r, "x")
				v.height, _ = strconv.Atoi(hs)
			}
			v.bandwidth, _ = strconv.Atoi(hlsAttr(l, "BANDWIDTH"))
			if v.uri != "" {
				variants = append(variants, v)
			}
		case strings.HasPrefix(l, "#EXT-X-MEDIA:"):
			media = append(media, l)
		case strings.HasPrefix(l, "#EXT-X-I-FRAME-STREAM-INF:"), strings.HasPrefix(l, "#EXT-X-SESSION-DATA"):
		case strings.HasPrefix(l, "#"):
			other = append(other, l)
		}
	}
	return variants, media, other, nil
}

// ytHLSPlayable is the variants the phone plays: the H.264 ones, and of those the ones
// whose CODECS name AAC too, if any do. An error when there is no H.264 variant.
func ytHLSPlayable(variants []hlsVariant) ([]hlsVariant, error) {
	var h264, withAAC []hlsVariant
	for _, v := range variants {
		if hlsH264(v.codecs) {
			h264 = append(h264, v)
			if strings.Contains(strings.ToLower(v.codecs), "mp4a") {
				withAAC = append(withAAC, v)
			}
		}
	}
	if len(h264) == 0 {
		return nil, fmt.Errorf("no H.264 variant in the HLS playlist")
	}
	if len(withAAC) > 0 {
		return withAAC, nil
	}
	return h264, nil
}

// ytHLSHeights is the heights a master playlist can be resolved at, each once, tallest
// first: those of the variants ytFilterHLSMaster keeps for some maxHeight up to
// ytHLSMaxHeight. nil when the playlist has no H.264 variant.
func ytHLSHeights(body, masterURL string) []int {
	variants, _, _, err := hlsParseMaster(body, masterURL)
	if err != nil {
		return nil
	}
	h264, err := ytHLSPlayable(variants)
	if err != nil {
		return nil
	}
	seen := map[int]bool{}
	var out []int
	low := h264[0].height
	for _, v := range h264 {
		if v.height < low {
			low = v.height
		}
		if v.height > 0 && v.height <= ytHLSMaxHeight && !seen[v.height] {
			seen[v.height] = true
			out = append(out, v.height)
		}
	}
	if len(out) == 0 && low > 0 {
		// Nothing fits: every maxHeight gets the shortest variant.
		out = []int{low}
	}
	sort.Sort(sort.Reverse(sort.IntSlice(out)))
	return out
}

// ytFilterHLSMaster cuts a master playlist down to the H.264 variants no taller than
// maxHeight -- those whose CODECS name AAC too, if any do -- with the audio renditions
// they use, and no subtitle, caption or I-frame playlists. Without a variant at or
// under maxHeight it keeps the shortest H.264 one. It returns the playlist and the
// variant a player would want most (the tallest, then the highest bandwidth), which
// it lists first; an error
// when there is no H.264 variant at all.
func ytFilterHLSMaster(body, masterURL string, maxHeight int) (string, hlsVariant, error) {
	variants, media, other, err := hlsParseMaster(body, masterURL)
	if err != nil {
		return "", hlsVariant{}, err
	}
	base, _ := url.Parse(masterURL)
	h264, err := ytHLSPlayable(variants)
	if err != nil {
		return "", hlsVariant{}, err
	}
	var keep []hlsVariant
	for _, v := range h264 {
		if v.height > 0 && v.height <= maxHeight {
			keep = append(keep, v)
		}
	}
	if len(keep) == 0 {
		low := h264[0]
		for _, v := range h264[1:] {
			if v.height < low.height {
				low = v
			}
		}
		keep = []hlsVariant{low}
	}
	// Best first: an HLS player starts with the first variant and only then moves
	// up or down as the network allows. YouTube lists 240p first, so playback
	// started blurry and took a long time to sharpen, or never did.
	sort.SliceStable(keep, func(i, j int) bool {
		if keep[i].height != keep[j].height {
			return keep[i].height > keep[j].height
		}
		return keep[i].bandwidth > keep[j].bandwidth
	})
	best := keep[0]
	groups := map[string]bool{}
	for _, v := range keep {
		if v.audio != "" {
			groups[v.audio] = true
		}
	}

	var b strings.Builder
	b.WriteString("#EXTM3U\n")
	for _, l := range other {
		b.WriteString(l + "\n")
	}
	for _, l := range media {
		if hlsAttr(l, "TYPE") != "AUDIO" || !groups[hlsAttr(l, "GROUP-ID")] {
			continue
		}
		if u := hlsAttr(l, "URI"); u != "" {
			abs := hlsAbs(base, u)
			if abs == "" {
				continue
			}
			l = hlsDropAttr(l, "URI") + ",URI=\"" + abs + "\""
		}
		b.WriteString(l + "\n")
	}
	for _, v := range keep {
		inf := hlsDropAttr(hlsDropAttr(v.inf, "SUBTITLES"), "CLOSED-CAPTIONS")
		b.WriteString(inf + "\n" + v.uri + "\n")
	}
	return b.String(), best, nil
}

// ytHLSAudioURI is the URI of the default (else the first) rendition of an audio group.
func ytHLSAudioURI(playlist, group string) string {
	first := ""
	for _, l := range strings.Split(playlist, "\n") {
		if !strings.HasPrefix(l, "#EXT-X-MEDIA:") || hlsAttr(l, "TYPE") != "AUDIO" || hlsAttr(l, "GROUP-ID") != group {
			continue
		}
		u := hlsAttr(l, "URI")
		if hlsAttr(l, "DEFAULT") == "YES" && u != "" {
			return u
		}
		if first == "" {
			first = u
		}
	}
	return first
}

// ytHLSFetch GETs a playlist. A non-200 answer is a ytStatusError.
func ytHLSFetch(ctx context.Context, u string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", ytStreamUA)
	resp, err := ytHLSHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return "", &ytStatusError{resp.StatusCode}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(strings.TrimSpace(string(b)), "#EXTM3U") {
		return "", fmt.Errorf("not an HLS playlist")
	}
	return string(b), nil
}

// ytHLSProbe checks that a media playlist is served and so is the start of its first
// segment: ANDROID_VR's live HLS, for one, lists playlists that load and segments that
// are 403.
func ytHLSProbe(ctx context.Context, playlistURL string) error {
	pl, err := ytHLSFetch(ctx, playlistURL)
	if err != nil {
		return fmt.Errorf("playlist: %w", err)
	}
	base, _ := url.Parse(playlistURL)
	seg := ""
	for _, l := range strings.Split(pl, "\n") {
		if l = strings.TrimSpace(l); l != "" && !strings.HasPrefix(l, "#") {
			seg = hlsAbs(base, l)
			break
		}
	}
	if seg == "" {
		return fmt.Errorf("playlist has no segment")
	}
	resp, err := ytRangeGet(ctx, ytHLSHTTP, seg, 0, 1023)
	if err != nil {
		return fmt.Errorf("segment: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("segment: http %d", resp.StatusCode)
	}
	return nil
}

// ytResolveHLS checks a player response's HLS master for videoID (an H.264 variant no
// taller than maxHeight whose playlist, audio rendition and first segment are served),
// remembers it for /ythls, and returns the proxy's URL with the heights it can be
// resolved at.
func ytResolveHLS(ctx context.Context, videoID, master string, maxHeight int, live bool) (videoStream, error) {
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	body, err := ytHLSFetch(cctx, master)
	if err != nil {
		return videoStream{}, fmt.Errorf("HLS master: %w", err)
	}
	pl, best, err := ytFilterHLSMaster(body, master, maxHeight)
	if err != nil {
		return videoStream{}, err
	}
	if err := ytHLSProbe(cctx, best.uri); err != nil {
		return videoStream{}, fmt.Errorf("HLS video: %w", err)
	}
	if best.audio != "" {
		au := ytHLSAudioURI(pl, best.audio)
		if au == "" {
			return videoStream{}, fmt.Errorf("HLS audio group %q has no playlist", best.audio)
		}
		if err := ytHLSProbe(cctx, au); err != nil {
			return videoStream{}, fmt.Errorf("HLS audio: %w", err)
		}
	}
	ytHLSPut(videoID, master, live)
	return videoStream{URL: ytHLSProxyURL(videoID, maxHeight), Protocol: "hls", Height: best.height,
		Heights: ytHLSHeights(body, master), Live: live}, nil
}

// ytHLSResolve is how /ythls resolves a video it has no (working) master for.
var ytHLSResolve = func(ctx context.Context, id string, maxHeight int) error {
	_, err := (&youtubeProvider{}).StreamVideo(ctx, id, maxHeight)
	return err
}

func handleYtHLS(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		http.Error(w, "missing id", http.StatusBadRequest)
		return
	}
	h, _ := strconv.Atoi(r.URL.Query().Get("h"))
	if h <= 0 || h > ytHLSMaxHeight {
		h = ytHLSMaxHeight
	}
	reresolved := false
	m, ok := ytHLSGet(id)
	if !ok {
		if err := ytHLSResolve(r.Context(), id, h); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		reresolved = true
		if m, ok = ytHLSGet(id); !ok {
			http.Error(w, "youtube: no HLS for this video", http.StatusBadGateway)
			return
		}
	}
	body, err := ytHLSFetch(r.Context(), m.url)
	var se *ytStatusError
	if err != nil && !reresolved && errors.As(err, &se) && (se.code == http.StatusForbidden || se.code == http.StatusNotFound || se.code == http.StatusGone) {
		log.Printf("ythls %s: master refused (http %d), re-resolving", id, se.code)
		if rerr := ytHLSResolve(r.Context(), id, h); rerr != nil {
			http.Error(w, "re-resolve: "+rerr.Error(), http.StatusBadGateway)
			return
		}
		if m, ok = ytHLSGet(id); ok {
			body, err = ytHLSFetch(r.Context(), m.url)
		}
	}
	if err != nil {
		http.Error(w, "youtube HLS: "+err.Error(), http.StatusBadGateway)
		return
	}
	pl, _, err := ytFilterHLSMaster(body, m.url, h)
	if err != nil {
		http.Error(w, "youtube HLS: "+err.Error(), http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, pl)
}
