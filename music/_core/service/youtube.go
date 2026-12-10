package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/cookiejar"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// youtubeProvider: a free, no-DRM source. The device has no Python/yt-dlp, so we
// talk to YouTube's InnerTube API DIRECTLY from the Go backend (self-contained, no
// middleman) -- search via the WEB client, and resolve a direct audio stream URL via
// the VISIONOS client (see itPlayerClients), whose URLs are UN-ciphered (no signature
// or n descrambling) and need no PO token. The URL is then played by the shared gst
// stream player (curl | decodebin) through the local /ytstream proxy, which fetches it
// in 1 MiB ranges (needed for the older ANDROID_VR URLs, harmless for VISIONOS ones,
// see ytstream.go), and decodes AAC (itag 140, ffdec_aac) or Opus (itag 251, opusdec)
// -- both present on the device. This establishes the stream-URL connector pattern.
type youtubeProvider struct{}

func (y *youtubeProvider) ID() string   { return "youtube" }
func (y *youtubeProvider) Name() string { return "YouTube Music" }

const innertubeKey = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"

type itClient struct {
	name, version, userAgent string
	num                      int // X-Youtube-Client-Name (0 = omit)
	extra                    map[string]interface{}
}

// itPlayerClients are the anonymous player clients, tried in this order until one
// yields a format whose URL googlevideo actually serves.
//
// VISIONOS first: since 2026-08-17 YouTube refuses every ANDROID_VR 1.65.10 format
// (yt-dlp PR #17461, issue #17456), which is what cut our playback short after 1 MiB
// (tests/known-issues.json "live_playback/youtube", commit b0bfb87). yt-dlp
// (default and only JS-less client since #17261) and NewPipeExtractor (v0.26.3, #1508)
// moved to VISIONOS, which needs no JS player and no PO token.
//
// Measured from a desktop host on 2026-11-05 with youtube_measure_test.go: VISIONOS
// answers OK with un-ciphered URLs (no n parameter) for adaptive H.264 video (avc1, up
// to 1080p), AAC 139/140 and Opus 249-251, and an hlsManifestUrl, but NO progressive
// muxed format (no itag 18/22). Its URLs serve any range, a whole file in one range
// and a plain GET (the latter paced to about twice the bitrate). ANDROID_VR still
// lists itag 18, but 18 and 251 are 403 from the first byte and 140 past 1 MiB;
// TVHTML5_SIMPLY_EMBEDDED_PLAYER ("no longer supported"), WEB_EMBEDDED_PLAYER ("This
// video is unavailable") and ANDROID (http 400 "Precondition check failed") resolved
// nothing. They are kept behind VISIONOS as fallbacks in case one comes back; each is
// only asked when everything before it failed. IOS is deliberately omitted -- it 400s
// with "Precondition check failed" (needs attestation we can't provide).
var itPlayerClients = []itClient{
	visionOSClient,
	androidVRClient,
	{name: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", version: "2.0",
		extra: map[string]interface{}{"clientScreen": "EMBED"}},
	{name: "WEB_EMBEDDED_PLAYER", version: "1.20240723.01.00",
		userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
		extra:     map[string]interface{}{"clientScreen": "EMBED"}},
	{name: "ANDROID", version: "19.29.37",
		userAgent: "com.google.android.youtube/19.29.37 (Linux; U; Android 11) gzip",
		extra:     map[string]interface{}{"androidSdkVersion": 30}},
}

// visionOSUA is the user agent yt-dlp sends for VISIONOS, both as the User-Agent header
// and as context.client.userAgent.
const visionOSUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"

// visionOSClient is YouTube for Apple Vision Pro. Context copied from yt-dlp master
// (commit 12ac9ac, 2026-10-21), yt_dlp/extractor/youtube/_base.py INNERTUBE_CLIENTS
// ['visionos']: clientName VISIONOS, clientVersion 1.02, deviceMake Apple, deviceModel
// RealityDevice17,1, osName visionOS, osVersion 26.5.23O471, the Safari userAgent above,
// INNERTUBE_CONTEXT_CLIENT_NAME 101 (X-YouTube-Client-Name), REQUIRE_JS_PLAYER False and
// no GVS PO token policy. NewPipeExtractor (ClientsConstants.java, dev 61e04a4) sends the
// same client id 101, name and device model, with version 1.04, osVersion 26.6.0.23O770
// and a "com.google.visionos.youtube/..." user agent. Its URLs are un-ciphered.
var visionOSClient = itClient{
	name: "VISIONOS", version: "1.02", num: 101,
	userAgent: visionOSUA,
	extra: map[string]interface{}{
		"deviceMake": "Apple", "deviceModel": "RealityDevice17,1",
		"osName": "visionOS", "osVersion": "26.5.23O471",
		"userAgent": visionOSUA,
	},
}

// Clients used WITH the user's OAuth token (Authorization: Bearer). The token is
// issued for the "YouTube on TV" client, so it MUST be paired with the TVHTML5
// client context (other clients 400). Authenticated requests clear the bot-check,
// so official music resolves. Tried before the anonymous clients when signed in.
var itAuthedClients = []itClient{
	// Mobile clients return UN-ciphered URLs; with the OAuth token they also clear
	// the bot-check. TVHTML5 is a fallback (clears the check but returns ciphered
	// URLs we can't yet descramble). ANDROID_VR is refused since 2026-08-17 (see
	// itPlayerClients) and kept only in case that is lifted.
	androidVRClient,
	{name: "ANDROID", version: "19.29.37",
		userAgent: "com.google.android.youtube/19.29.37 (Linux; U; Android 11) gzip",
		extra:     map[string]interface{}{"androidSdkVersion": 30}},
	{name: "TVHTML5", version: "7.20240724.13.00"},
}

// androidVRClient is the Oculus Quest ("VR") InnerTube client. Until 2026-08-17 (when
// YouTube started refusing all its formats, see itPlayerClients) its player responses
// carry DIRECT, un-ciphered, un-throttled audio URLs and — crucially — it clears the
// "sign in to confirm you're not a bot" gate on OFFICIAL music tracks (the ATV art
// tracks) with NOTHING but an anonymous visitor session (visitorData + visitor
// cookies). No OAuth, no PoToken, no signature descrambling. This is the whole reason
// YouTube Music playback works self-contained on-device. Client name number is 28.
var androidVRClient = itClient{
	name: "ANDROID_VR", version: "1.65.10", num: 28,
	userAgent: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
	extra: map[string]interface{}{
		"deviceMake": "Oculus", "deviceModel": "Quest 3",
		"androidSdkVersion": 32, "osName": "Android", "osVersion": "12L",
	},
}

// itHTTP carries a cookie jar so the anonymous visitor cookies YouTube sets on the
// bootstrap page GET (VISITOR_INFO1_LIVE / VISITOR_PRIVACY_METADATA / YSC / SOCS) ride
// along on the subsequent InnerTube POSTs — required, together with visitorData, to
// clear the bot-check for official music.
var itHTTP = func() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Timeout: 25 * time.Second, Jar: jar}
}()

// ---- anonymous visitor session (visitorData) ----
// yt-dlp's trick: GET a normal YouTube page (which Set-Cookies a visitor session and
// embeds a matching "visitorData" token in its ytcfg), then send BOTH on every player
// call. Cached and refreshed lazily; a stale token just re-bootstraps.
var (
	ytVisMu     sync.Mutex
	ytVisData   string
	ytVisAt     time.Time
	ytVisitorRe = regexp.MustCompile(`"visitorData":\s*"([^"]+)"`)
)

const ytVisitorTTL = 3 * time.Hour

// ytVisitorData returns a cached visitorData token, bootstrapping one if missing/stale.
// force=true discards the cache first (used after a LOGIN_REQUIRED to get a fresh one).
func ytVisitorData(ctx context.Context, force bool) string {
	ytVisMu.Lock()
	defer ytVisMu.Unlock()
	if !force && ytVisData != "" && time.Since(ytVisAt) < ytVisitorTTL {
		return ytVisData
	}
	req, err := http.NewRequestWithContext(ctx, "GET",
		itBaseURL("www.youtube.com")+"/?bpctr=9999999999&has_verified=1", nil)
	if err != nil {
		return ytVisData
	}
	// A browser UA on the bootstrap page so the ytcfg (and its visitorData) is present.
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	resp, err := itHTTP.Do(req)
	if err != nil {
		log.Printf("youtube visitor bootstrap: %v", err)
		return ytVisData
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if m := ytVisitorRe.FindSubmatch(body); m != nil {
		ytVisData = string(m[1])
		ytVisAt = time.Now()
		log.Printf("youtube visitor bootstrap: got visitorData (len %d)", len(ytVisData))
	} else {
		log.Printf("youtube visitor bootstrap: visitorData not found in page")
	}
	return ytVisData
}

// itBaseURL is where InnerTube calls for host go; tests point it at a fake.
var itBaseURL = func(host string) string { return "https://" + host }

// innertubePost issues an InnerTube v1 call and returns the raw top-level fields.
// If bearer != "" the request is authenticated as the signed-in YouTube account
// (Authorization: Bearer), which clears the "confirm you're not a bot" gate.
func innertubePost(ctx context.Context, host, endpoint string, cl itClient, body map[string]interface{}, bearer, visitorData string) (map[string]json.RawMessage, error) {
	client := map[string]interface{}{
		"clientName": cl.name, "clientVersion": cl.version, "hl": "en", "gl": "US",
	}
	if visitorData != "" {
		client["visitorData"] = visitorData
	}
	for k, v := range cl.extra {
		client[k] = v
	}
	full := map[string]interface{}{"context": map[string]interface{}{"client": client}}
	for k, v := range body {
		full[k] = v
	}
	buf, _ := json.Marshal(full)
	// OAuth (bearer) requests must NOT carry the web API key — mixing them yields
	// http 400. Anonymous requests use the key.
	url := itBaseURL(host) + "/youtubei/v1/" + endpoint + "?prettyPrint=false"
	if bearer == "" {
		url += "&key=" + innertubeKey
	}
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if cl.userAgent != "" {
		req.Header.Set("User-Agent", cl.userAgent)
	}
	req.Header.Set("Origin", "https://"+host)
	if cl.num != 0 {
		req.Header.Set("X-Youtube-Client-Name", fmt.Sprintf("%d", cl.num))
		req.Header.Set("X-Youtube-Client-Version", cl.version)
	}
	if visitorData != "" {
		req.Header.Set("X-Goog-Visitor-Id", visitorData)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := itHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		snip, _ := io.ReadAll(io.LimitReader(resp.Body, 900))
		return nil, fmt.Errorf("innertube %s/%s: http %d: %s", cl.name, endpoint, resp.StatusCode, strings.TrimSpace(string(snip)))
	}
	var out map[string]json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

// StreamURL resolves an audio stream for a videoId, preferring AAC (itag 140)
// then Opus (itag 251/250/249) — both decodable on-device. What it returns is the
// local /ytstream proxy, not the googlevideo URL itself: googlevideo answers a plain
// GET with 403 and serves the file only in <= 1 MiB ranges (see ytstream.go). The
// URL is resolved here all the same, so a track that cannot play fails the /play call
// and the format badge is set; the proxy picks the resolved URL up from its cache.
func (y *youtubeProvider) StreamURL(ctx context.Context, trackID string) (string, error) {
	return y.StreamURLFormat(ctx, trackID, "")
}

// StreamURLFormat resolves preferring a specific format label (e.g. "OPUS 160") for the
// tap-to-switch selector; falls back to the default preference if that format isn't
// available. Implements the optional formatSelector capability (see provider.go). The
// label rides along in the proxy URL, so a re-resolve in the proxy keeps the format.
func (y *youtubeProvider) StreamURLFormat(ctx context.Context, trackID, prefFormat string) (string, error) {
	if _, err := ytResolveDirect(ctx, trackID, prefFormat); err != nil {
		return "", err
	}
	return ytProxyURL(trackID, prefFormat), nil
}

// StreamVideo resolves a playable video for a videoId (the optional videoResolver
// capability, see provider.go). The SoC's hardware decoder (OMX.qcom.video.decoder.avc)
// only does H.264, not VP9/AV1, so only H.264 with AAC is returned:
//
//   - a PROGRESSIVE file, a single muxed H.264+AAC stream (itag 22 = 720p, else itag
//     18 = 360p), played as it is; or, when no client offers one that googlevideo serves,
//   - HLS: the client's hlsManifestUrl, cut down by the local /ythls proxy to its H.264
//     variants no taller than maxHeight (see ythls.go), for on-demand videos and live.
//
// As measured on 2026-11-05 (see itPlayerClients) the first finds nothing: VISIONOS
// lists no muxed format and ANDROID_VR's itag 18 is refused (403). VISIONOS's HLS
// master playlist has avc1 video variants (and VP9 ones for on-demand videos) whose
// audio is a separate AAC rendition, MPEG-TS segments throughout. maxHeight <= 0 or
// over ytHLSMaxHeight means ytHLSMaxHeight (720).
func (y *youtubeProvider) StreamVideo(ctx context.Context, trackID string, maxHeight int) (videoStream, error) {
	if maxHeight <= 0 || maxHeight > ytHLSMaxHeight {
		maxHeight = ytHLSMaxHeight
	}
	r, err := y.resolve(ctx, trackID, "", "video", maxHeight)
	if err != nil {
		return videoStream{}, err
	}
	return r, nil
}

func (y *youtubeProvider) streamURL(ctx context.Context, trackID, prefFormat, kind string) (string, error) {
	r, err := y.resolve(ctx, trackID, prefFormat, kind, ytHLSMaxHeight)
	return r.URL, err
}

// resolve asks the player clients in turn for trackID: an audio URL (kind "audio"), or
// a video (kind "video": progressive, else HLS no taller than maxHeight).
func (y *youtubeProvider) resolve(ctx context.Context, trackID, prefFormat, kind string, maxHeight int) (videoStream, error) {
	if trackID == "" {
		return videoStream{}, fmt.Errorf("no track id")
	}
	// Build the attempt list: anonymous clients FIRST — ANDROID_VR + a visitor session
	// resolves official music with no login, no cipher, no throttle. The OAuth clients
	// are only a fallback (and a stale TV-issued token otherwise just wastes attempts).
	type attempt struct {
		cl     itClient
		bearer string
	}
	var attempts []attempt
	for _, cl := range itPlayerClients {
		attempts = append(attempts, attempt{cl, ""})
	}
	token := ytAccessToken()
	if token != "" {
		for _, cl := range itAuthedClients {
			attempts = append(attempts, attempt{cl, token})
		}
	}
	// Anonymous visitor session — the key that clears the bot-check on official music
	// for ANDROID_VR. Fetched once, refreshed on demand if a call comes back LOGIN_REQUIRED.
	vd := ytVisitorData(ctx, false)
	log.Printf("youtube resolve %s: authed=%v visitor=%v (%d attempts)", trackID, token != "", vd != "", len(attempts))

	var lastErr error
	refreshedVD := false
	triedRefresh := false
resolve:
	for {
		for _, a := range attempts {
			cl := a.cl
		retry:
			res, err := innertubePost(ctx, "www.youtube.com", "player", cl, map[string]interface{}{
				"videoId": trackID, "contentCheckOk": true, "racyCheckOk": true,
			}, a.bearer, vd)
			if err != nil {
				log.Printf("youtube player %s(%s): %v", cl.name, trackID, err)
				lastErr = err
				continue
			}
			// playability gate
			if ps, ok := res["playabilityStatus"]; ok {
				var st struct {
					Status string `json:"status"`
					Reason string `json:"reason"`
				}
				_ = json.Unmarshal(ps, &st)
				if st.Status != "" && st.Status != "OK" {
					// A bot/login gate usually means our visitor token went stale — mint a
					// fresh one and retry this client ONCE before giving up on it.
					if !refreshedVD && (st.Status == "LOGIN_REQUIRED" || strings.Contains(st.Reason, "bot")) {
						refreshedVD = true
						vd = ytVisitorData(ctx, true)
						if vd != "" {
							log.Printf("youtube player %s(%s): %s → retrying with fresh visitorData", cl.name, trackID, st.Status)
							goto retry
						}
					}
					lastErr = fmt.Errorf("%s: %s %s", cl.name, st.Status, st.Reason)
					log.Printf("youtube player %s(%s): %v", cl.name, trackID, lastErr)
					continue
				}
			}
			sd, ok := res["streamingData"]
			if !ok {
				lastErr = fmt.Errorf("%s: no streamingData", cl.name)
				continue
			}
			var streaming ytStreamingData
			if json.Unmarshal(sd, &streaming) != nil {
				continue
			}
			log.Printf("youtube player %s(%s): formats=%d/%d hls=%v dash=%v", cl.name, trackID,
				len(streaming.Formats), len(streaming.AdaptiveFormats), streaming.HlsManifestURL != "", streaming.DashManifestURL != "")
			var directURL, cipher string
			var pickedItag, pickedHeight int
			var pickedMime string
			if f, ok := ytPickFormat(streaming, kind, prefFormat, maxHeight); ok {
				directURL, cipher = f.URL, f.SignatureCipher
				pickedItag, pickedMime, pickedHeight = f.Itag, f.MimeType, f.Height
			}
			// No progressive video that plays: this client's HLS, if it has one.
			hls := func() (videoStream, error) {
				if streaming.HlsManifestURL == "" {
					return videoStream{}, fmt.Errorf("%s: no progressive H.264 and no HLS", cl.name)
				}
				var details struct {
					IsLive bool `json:"isLive"`
				}
				_ = json.Unmarshal(res["videoDetails"], &details)
				v, err := ytResolveHLS(ctx, trackID, streaming.HlsManifestURL, maxHeight, details.IsLive)
				if err != nil {
					return videoStream{}, fmt.Errorf("%s: %w", cl.name, err)
				}
				log.Printf("youtube player %s(%s): resolved video as HLS (verified) [%dp, live %v]", cl.name, trackID, v.Height, v.Live)
				return v, nil
			}
			best := directURL
			if best == "" && cipher != "" { // TVHTML5 gives ciphered URLs -- descramble via base.js
				if u, derr := decipherSignatureCipher(ctx, cipher); derr == nil {
					best = u
					log.Printf("youtube player %s(%s): resolved via decipher", cl.name, trackID)
				} else {
					log.Printf("youtube player %s(%s): decipher failed: %v", cl.name, trackID, derr)
				}
			}
			if best != "" {
				// The player API can say playabilityStatus:OK yet hand back a googlevideo
				// CDN url that then 403s (bot-check / expired / throttled) -- the app plays
				// it, it fails instantly, and the track "skips". Verify the url is actually
				// served before returning it; if not, fall through to the next client.
				if ytProbePlayable(ctx, best) {
					if kind == "audio" {
						// Distinct audio-format labels available for this track -- for
						// the badge and the tap-to-switch selector. No equivalent UI for
						// video mode, so this is skipped there.
						var avail []string
						seenFmt := map[string]bool{}
						for i := range streaming.AdaptiveFormats {
							f := &streaming.AdaptiveFormats[i]
							if strings.HasPrefix(f.MimeType, "audio/") {
								if l := ytFmtLabel(f.Itag, f.MimeType); l != "" && !seenFmt[l] {
									seenFmt[l] = true
									avail = append(avail, l)
								}
							}
						}
						reportFormats(ctx, ytFmtLabel(pickedItag, pickedMime), avail)
					}
					log.Printf("youtube player %s(%s): resolved %s url (verified) [itag %d]", cl.name, trackID, kind, pickedItag)
					out := videoStream{URL: best}
					if kind == "video" {
						out.Protocol, out.Height = "progressive", pickedHeight
						out.Heights = ytVideoHeights(streaming)
					}
					return out, nil
				}
				lastErr = fmt.Errorf("%s: resolved url failed playability probe", cl.name)
				log.Printf("youtube player %s(%s): %v", cl.name, trackID, lastErr)
			} else {
				lastErr = fmt.Errorf("%s: no direct %s url (ciphered?)", cl.name, kind)
				log.Printf("youtube player %s(%s): %v", cl.name, trackID, lastErr)
			}
			if kind == "video" {
				v, err := hls()
				if err == nil {
					return v, nil
				}
				lastErr = err
				log.Printf("youtube player %s(%s): %v", cl.name, trackID, err)
			}
		}
		// AUTO-HEAL: a whole pass produced no *playable* url. Force-refresh the visitor
		// session + cipher transforms ONCE and retry — this recovers the stale state that
		// a process restart used to fix, without needing a restart.
		if !triedRefresh {
			triedRefresh = true
			log.Printf("youtube %s: no playable url this pass — refreshing visitorData+cipher and retrying", trackID)
			vd = ytVisitorData(ctx, true)
			resetCipherCache()
			continue resolve
		}
		break
	}
	return videoStream{}, fmt.Errorf("youtube: could not resolve stream url: %v", lastErr)
}

// ytFormat is one entry of streamingData.formats / adaptiveFormats.
type ytFormat struct {
	Itag            int    `json:"itag"`
	URL             string `json:"url"`
	MimeType        string `json:"mimeType"`
	SignatureCipher string `json:"signatureCipher"`
	Height          int    `json:"height"`
	ContentLength   int64  `json:"contentLength,string"`
}

// ytStreamingData is the part of a player response the resolver reads.
type ytStreamingData struct {
	// AdaptiveFormats: split video-only / audio-only streams; the audio path picks
	// from these.
	AdaptiveFormats []ytFormat `json:"adaptiveFormats"`
	// Formats: progressive (single muxed video+audio file) streams -- itag 18/22,
	// H.264+AAC. Used only by the video path (kind=="video").
	Formats               []ytFormat `json:"formats"`
	HlsManifestURL        string     `json:"hlsManifestUrl"`
	DashManifestURL       string     `json:"dashManifestUrl"`
	ServerAbrStreamingURL string     `json:"serverAbrStreamingUrl"`
}

// ytFindItag returns the format with that itag, muxed or adaptive, or nil.
func ytFindItag(st ytStreamingData, itag int) *ytFormat {
	for _, list := range [][]ytFormat{st.Formats, st.AdaptiveFormats} {
		for i := range list {
			if list[i].Itag == itag {
				return &list[i]
			}
		}
	}
	return nil
}

// ytPickFormat chooses the format to play: for audio AAC (itag 140), then the Opus
// tiers, then any audio, with the itags matching prefFormat (an ytFmtLabel label, from
// the format selector) moved to the front; for video the first of ytVideoFormats no
// taller than maxHeight (any, for maxHeight <= 0), else the last of them. A format
// counts when it has a direct URL or a signatureCipher; ok is false when none does.
func ytPickFormat(st ytStreamingData, kind, prefFormat string, maxHeight int) (ytFormat, bool) {
	if kind == "video" {
		list := ytVideoFormats(st)
		if len(list) == 0 {
			return ytFormat{}, false
		}
		for _, f := range list {
			if maxHeight <= 0 || f.Height <= maxHeight {
				return f, true
			}
		}
		return list[len(list)-1], true
	}
	order := []int{140, 251, 250, 249, 0}
	if prefFormat != "" {
		var pref []int
		for _, it := range []int{139, 140, 141, 249, 250, 251, 256, 258} {
			if ytFmtLabel(it, "") == prefFormat {
				pref = append(pref, it)
			}
		}
		order = append(pref, order...)
	}
	for _, want := range order {
		for _, f := range st.AdaptiveFormats {
			match := want > 0 && f.Itag == want
			if want == 0 {
				match = strings.HasPrefix(f.MimeType, "audio/")
			}
			if match && (f.URL != "" || f.SignatureCipher != "") {
				return f, true
			}
		}
	}
	return ytFormat{}, false
}

// ytVideoFormats is the progressive files a video can be played from, best first: the
// muxed H.264+AAC itags only, 22 (720p) then 18 (360p) -- the SoC decoder is
// H.264-only and a single muxed file needs no muxing here -- that have a direct URL or
// a signatureCipher.
func ytVideoFormats(st ytStreamingData) []ytFormat {
	var out []ytFormat
	for _, want := range []int{22, 18} {
		for _, f := range st.Formats {
			if f.Itag == want && (f.URL != "" || f.SignatureCipher != "") {
				out = append(out, f)
				break
			}
		}
	}
	return out
}

// ytVideoHeights is the heights of ytVideoFormats up to ytHLSMaxHeight, each once,
// tallest first: those a progressive video can be resolved at.
func ytVideoHeights(st ytStreamingData) []int {
	seen := map[int]bool{}
	var out []int
	for _, f := range ytVideoFormats(st) {
		if f.Height > 0 && f.Height <= ytHLSMaxHeight && !seen[f.Height] {
			seen[f.Height] = true
			out = append(out, f.Height)
		}
	}
	sort.Sort(sort.Reverse(sort.IntSlice(out)))
	return out
}

// ytFmtLabel maps a YouTube audio itag / mimeType to a short quality badge string.
func ytFmtLabel(itag int, mime string) string {
	switch itag {
	case 139:
		return "AAC 48"
	case 140:
		return "AAC 128"
	case 141:
		return "AAC 256"
	case 249:
		return "OPUS 50"
	case 250:
		return "OPUS 70"
	case 251:
		return "OPUS 160"
	case 256, 258:
		return "AAC"
	}
	if strings.Contains(mime, "opus") || strings.Contains(mime, "webm") {
		return "OPUS"
	}
	if strings.Contains(mime, "mp4") || strings.Contains(mime, "aac") || strings.Contains(mime, "mp4a") {
		return "AAC"
	}
	return "AUDIO"
}

// ytProbePlayable checks that a resolved googlevideo URL is actually served rather than
// refused (403 bot-check / expired / throttled) in a way the player API didn't surface.
//
// It sends exactly the request the /ytstream proxy starts with -- the first ytChunkSize
// range, same client and headers -- and requires a 206 with a Content-Range carrying the
// total length, which the proxy needs. A probe of bytes=0-1 is not enough: googlevideo
// decides on the request shape (it refuses a plain GET and ranges over 1 MiB, accepts
// small ones), so a tiny probe passed for URLs that the old curl-the-URL player could
// not play. Since the proxy only ever issues ranges of at most ytChunkSize, a pass here
// means the proxy's requests are of a shape the server accepts. Only the first bytes are
// read; the rest of the response is dropped with the connection. Short timeout so it
// can't stall track start for long.
func ytProbePlayable(ctx context.Context, u string) bool {
	cctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	resp, err := ytRangeGet(cctx, ytStreamHTTP, u, 0, ytChunkSize-1)
	if err != nil {
		log.Printf("youtube probe: %v", err)
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		log.Printf("youtube probe: HTTP %d", resp.StatusCode)
		return false
	}
	first, _, total, ok := parseContentRange(resp.Header.Get("Content-Range"))
	if !ok || first != 0 || total <= 0 {
		log.Printf("youtube probe: unusable Content-Range %q", resp.Header.Get("Content-Range"))
		return false
	}
	var b [8]byte
	if _, err := io.ReadFull(resp.Body, b[:]); err != nil && total >= int64(len(b)) {
		log.Printf("youtube probe: read: %v", err)
		return false
	}
	return true
}

// ytSearchParams are the search filters ("sp" / params, a base64 protobuf, as the
// YouTube web site's filter menu sets them): "" is type Video, "live" is type Video and
// feature Live (streams on now).
var ytSearchParams = map[string]string{
	"":     "EgIQAQ%3D%3D",
	"live": "EgQQAUAB",
}

// Search queries YouTube (WEB client, video filter) and returns normalised tracks.
func (y *youtubeProvider) Search(ctx context.Context, query string, limit int) ([]providerTrack, error) {
	return y.SearchFiltered(ctx, query, "", limit)
}

// SearchFiltered is Search with one of ytSearchParams' filters (the optional
// filteredSearcher capability, see provider.go).
func (y *youtubeProvider) SearchFiltered(ctx context.Context, query, filter string, limit int) ([]providerTrack, error) {
	params, ok := ytSearchParams[filter]
	if !ok {
		return nil, fmt.Errorf("youtube: no search filter %q", filter)
	}
	if query == "" {
		return []providerTrack{}, nil
	}
	if limit <= 0 || limit > 40 {
		limit = 25
	}
	web := itClient{name: "WEB", version: "2.20240726.00.00", num: 1, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
	// Search is anonymous: the visitor session is enough. Never pass the OAuth token
	// here — it's issued for the TVHTML5 client and pairing it with WEB yields http 400
	// INVALID_ARGUMENT.
	res, err := innertubePost(ctx, "www.youtube.com", "search", web, map[string]interface{}{
		"query":  query,
		"params": params,
	}, "", ytVisitorData(ctx, false))
	if err != nil {
		return nil, err
	}
	tracks := parseYouTubeSearch(res, limit)
	return tracks, nil
}

// parseYouTubeSearch walks the WEB search response for videoRenderer items.
func parseYouTubeSearch(res map[string]json.RawMessage, limit int) []providerTrack {
	out := []providerTrack{}
	var top struct {
		Contents struct {
			TwoColumn struct {
				PrimaryContents struct {
					SectionList struct {
						Contents []struct {
							ItemSection struct {
								Contents []struct {
									Video *videoRenderer `json:"videoRenderer"`
								} `json:"contents"`
							} `json:"itemSectionRenderer"`
						} `json:"contents"`
					} `json:"sectionListRenderer"`
				} `json:"primaryContents"`
			} `json:"twoColumnSearchResultsRenderer"`
		} `json:"contents"`
	}
	if c, ok := res["contents"]; ok {
		_ = json.Unmarshal(c, &top.Contents)
	}
	for _, sec := range top.Contents.TwoColumn.PrimaryContents.SectionList.Contents {
		for _, it := range sec.ItemSection.Contents {
			if it.Video == nil || it.Video.VideoID == "" {
				continue
			}
			out = append(out, it.Video.toTrack())
			if len(out) >= limit {
				return out
			}
		}
	}
	return out
}

type videoRenderer struct {
	VideoID string `json:"videoId"`
	Title   struct {
		Runs []struct {
			Text string `json:"text"`
		} `json:"runs"`
	} `json:"title"`
	OwnerText struct {
		Runs []struct {
			Text string `json:"text"`
		} `json:"runs"`
	} `json:"ownerText"`
	LengthText struct {
		SimpleText string `json:"simpleText"`
	} `json:"lengthText"`
	PublishedTimeText struct {
		SimpleText string `json:"simpleText"`
	} `json:"publishedTimeText"`
	Thumbnail struct {
		Thumbnails []struct {
			URL string `json:"url"`
		} `json:"thumbnails"`
	} `json:"thumbnail"`
}

func (v *videoRenderer) toTrack() providerTrack {
	title, artist := "", ""
	if len(v.Title.Runs) > 0 {
		title = v.Title.Runs[0].Text
	}
	if len(v.OwnerText.Runs) > 0 {
		artist = v.OwnerText.Runs[0].Text
	}
	thumb := ""
	if n := len(v.Thumbnail.Thumbnails); n > 0 {
		thumb = v.Thumbnail.Thumbnails[n-1].URL // largest
	}
	return providerTrack{
		ID: v.VideoID, Provider: "youtube", Title: title, Artist: artist,
		Thumbnail: thumb, DurationMs: parseClockMs(v.LengthText.SimpleText),
		Published: v.PublishedTimeText.SimpleText,
		Path:      "youtube:" + v.VideoID,
	}
}

// parseClockMs turns "3:45" / "1:02:03" into milliseconds.
func parseClockMs(s string) int {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	parts := strings.Split(s, ":")
	sec := 0
	for _, p := range parts {
		n := 0
		for _, c := range p {
			if c < '0' || c > '9' {
				n = -1
				break
			}
			n = n*10 + int(c-'0')
		}
		if n < 0 {
			return 0
		}
		sec = sec*60 + n
	}
	return sec * 1000
}
