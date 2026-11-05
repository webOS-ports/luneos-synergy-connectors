package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
)

// vodMaster is shaped like VISIONOS's on-demand master (2026-11-05): two AAC audio
// groups, WebVTT captions, avc1 and VP9 video-only variants, an I-frame playlist.
const vodMaster = `#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:URI="https://m.example/a233.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="https://m.example/a234.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="https://m.example/a251.m3u8",TYPE=AUDIO,GROUP-ID="251",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="https://m.example/en.vtt.m3u8",TYPE=SUBTITLES,GROUP-ID="vtt",NAME="English",LANGUAGE="en"
#EXT-X-STREAM-INF:BANDWIDTH=300694,CODECS="avc1.4D4015,mp4a.40.5",RESOLUTION=426x240,AUDIO="233",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v229.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=610616,CODECS="avc1.4D401E,mp4a.40.2",RESOLUTION=640x360,AUDIO="234",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v230.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1248435,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=1280x720,AUDIO="234",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v232.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="234",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v270.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="vp09.00.31.08,mp4a.40.2",RESOLUTION=1280x720,AUDIO="251",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v612.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=300000,CODECS="vp09.00.21.08,mp4a.40.2",RESOLUTION=640x360,AUDIO="251",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE
https://m.example/v605.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=50000,CODECS="avc1.4D401F",URI="https://m.example/if.m3u8"
`

func hlsVariantURIs(pl string) []string {
	var out []string
	lines := strings.Split(pl, "\n")
	for i, l := range lines {
		if strings.HasPrefix(l, "#EXT-X-STREAM-INF") && i+1 < len(lines) {
			out = append(out, lines[i+1])
		}
	}
	return out
}

func TestFilterHLSMasterOnDemand(t *testing.T) {
	pl, best, err := ytFilterHLSMaster(vodMaster, "https://m.example/master", 720)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hlsVariantURIs(pl), []string{"https://m.example/v232.m3u8", "https://m.example/v230.m3u8", "https://m.example/v229.m3u8"}; !reflect.DeepEqual(got, want) {
		t.Errorf("variants %v, want %v", got, want)
	}
	if best.uri != "https://m.example/v232.m3u8" || best.height != 720 || best.audio != "234" {
		t.Errorf("best %+v", best)
	}
	for _, gone := range []string{"vp09", "a251", "SUBTITLES", "vtt", "I-FRAME", "CLOSED-CAPTIONS", "1080"} {
		if strings.Contains(pl, gone) {
			t.Errorf("%q left in:\n%s", gone, pl)
		}
	}
	for _, kept := range []string{"#EXT-X-INDEPENDENT-SEGMENTS", `GROUP-ID="233"`, `GROUP-ID="234"`, `URI="https://m.example/a234.m3u8"`} {
		if !strings.Contains(pl, kept) {
			t.Errorf("%q missing from:\n%s", kept, pl)
		}
	}
	if !strings.HasPrefix(pl, "#EXTM3U\n") {
		t.Error("no #EXTM3U first")
	}
	if ytHLSAudioURI(pl, "234") != "https://m.example/a234.m3u8" {
		t.Errorf("audio of 234: %q", ytHLSAudioURI(pl, "234"))
	}
}

func TestFilterHLSMasterLowerHeight(t *testing.T) {
	pl, best, err := ytFilterHLSMaster(vodMaster, "https://m.example/master", 360)
	if err != nil || best.height != 360 || len(hlsVariantURIs(pl)) != 2 || strings.Contains(pl, `GROUP-ID="251"`) {
		t.Fatalf("%v %+v\n%s", err, best, pl)
	}
	// Nothing short enough: the shortest H.264 variant, alone.
	pl, best, err = ytFilterHLSMaster(vodMaster, "https://m.example/master", 100)
	if err != nil || best.height != 240 || len(hlsVariantURIs(pl)) != 1 || strings.Contains(pl, `GROUP-ID="234"`) {
		t.Fatalf("%v %+v\n%s", err, best, pl)
	}
}

// The heights are those of the H.264 variants up to 720, whatever maxHeight is asked for
// later; with none that short, the shortest, which every maxHeight gets.
func TestHLSHeights(t *testing.T) {
	if got := ytHLSHeights(vodMaster, "https://m.example/master"); !reflect.DeepEqual(got, []int{720, 360, 240}) {
		t.Errorf("on demand: %v", got)
	}
	twice := "#EXTM3U\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=5,CODECS=\"avc1.4D401E,mp4a.40.2\",RESOLUTION=640x360\nhttps://m.example/a.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"avc1.4D401F,mp4a.40.2\",RESOLUTION=1280x720\nhttps://m.example/b.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=7,CODECS=\"avc1.4D401E,mp4a.40.2\",RESOLUTION=640x360\nhttps://m.example/c.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=3,CODECS=\"avc1.4D401E\",RESOLUTION=854x480\nhttps://m.example/d.m3u8\n"
	if got := ytHLSHeights(twice, "https://m.example/master"); !reflect.DeepEqual(got, []int{720, 360}) {
		t.Errorf("each once, those with AAC: %v", got)
	}
	tall := "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"avc1.640028\",RESOLUTION=1920x1080\nhttps://m.example/v.m3u8\n"
	if got := ytHLSHeights(tall, "https://m.example/master"); !reflect.DeepEqual(got, []int{1080}) {
		t.Errorf("only taller than 720: %v", got)
	}
	vp9 := "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"vp09.00.31.08\",RESOLUTION=1280x720\nhttps://m.example/v.m3u8\n"
	for _, m := range []string{vp9, "<html>"} {
		if got := ytHLSHeights(m, "https://m.example/master"); got != nil {
			t.Errorf("%q: %v", m, got)
		}
	}
}

func TestFilterHLSMasterNoH264(t *testing.T) {
	m := "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS=\"vp09.00.31.08,mp4a.40.2\",RESOLUTION=1280x720\nhttps://m.example/v.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS=\"av01.0.05M.08\",RESOLUTION=1280x720\nhttps://m.example/a.m3u8\n"
	if _, _, err := ytFilterHLSMaster(m, "https://m.example/master", 720); err == nil {
		t.Fatal("no error for a master with no H.264")
	}
	if _, _, err := ytFilterHLSMaster("<html>", "https://m.example/master", 720); err == nil {
		t.Fatal("no error for a page that is not a playlist")
	}
}

// Relative URIs come out absolute (the playlist is served from 127.0.0.1); a variant
// with no AAC is kept only when none has it; a variant with no URI line is dropped.
func TestFilterHLSMasterRelativeAndVideoOnly(t *testing.T) {
	m := "#EXTM3U\r\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"audio/a.m3u8\"\r\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=7,CODECS=\"avc1.4D401F\",RESOLUTION=854x480,AUDIO=\"a\"\r\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=5,CODECS=\"avc1.4D401E\",RESOLUTION=640x360,AUDIO=\"a\"\r\n# a comment\r\nv/360.m3u8\r\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"avc1.4D401F\",RESOLUTION=1280x720,AUDIO=\"a\"\r\n"
	pl, best, err := ytFilterHLSMaster(m, "https://h.example/x/master.m3u8?sig=1", 720)
	if err != nil {
		t.Fatal(err)
	}
	if best.uri != "https://h.example/x/v/360.m3u8" || !strings.Contains(pl, `URI="https://h.example/x/audio/a.m3u8"`) {
		t.Errorf("best %+v\n%s", best, pl)
	}
	if n := len(hlsVariantURIs(pl)); n != 1 {
		t.Errorf("%d variants", n)
	}
}

func TestHLSH264(t *testing.T) {
	for c, want := range map[string]bool{
		"avc1.4D401F,mp4a.40.2": true, "avc1.4D401F": true, "avc3.640028, mp4a.40.5": true,
		"vp09.00.31.08,mp4a.40.2": false, "avc1.4D401F,ec-3": false, "avc1.4D401F,vp09.00.31.08": false,
		"hvc1.1.6.L93.B0": false, "mp4a.40.2": false, "": false,
	} {
		if got := hlsH264(c); got != want {
			t.Errorf("%q: %v", c, got)
		}
	}
}

// Variants with AAC win over taller ones without it.
func TestFilterHLSMasterPrefersAAC(t *testing.T) {
	m := "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"avc1.4D401F\",RESOLUTION=1280x720\nhttps://m.example/silent.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=5,CODECS=\"avc1.4D401E,mp4a.40.2\",RESOLUTION=640x360\nhttps://m.example/v360.m3u8\n"
	pl, best, err := ytFilterHLSMaster(m, "https://m.example/master", 720)
	if err != nil || best.uri != "https://m.example/v360.m3u8" || strings.Contains(pl, "silent") {
		t.Fatalf("%v %+v\n%s", err, best, pl)
	}
}

func TestHLSAttr(t *testing.T) {
	l := `#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=1280x720,AUDIO="234"`
	for k, want := range map[string]string{"BANDWIDTH": "1", "CODECS": "avc1.4D401F,mp4a.40.2", "RESOLUTION": "1280x720", "AUDIO": "234", "NONE": ""} {
		if got := hlsAttr(l, k); got != want {
			t.Errorf("%s: %q, want %q", k, got, want)
		}
	}
	if got := hlsDropAttr(l, "CODECS"); got != `#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,AUDIO="234"` {
		t.Errorf("drop: %s", got)
	}
}

// fakeHLS serves a master (from master()), media playlists and segments; refuse lists
// paths answered 403.
type fakeHLS struct {
	mu     sync.Mutex
	master func(base string) string
	refuse map[string]bool
	hits   map[string]int
	srv    *httptest.Server
}

func newFakeHLS(t *testing.T, master func(base string) string) *fakeHLS {
	f := &fakeHLS{master: master, refuse: map[string]bool{}, hits: map[string]int{}}
	f.srv = httptest.NewServer(f)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeHLS) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.hits[r.URL.Path]++
	refused := f.refuse[r.URL.Path]
	f.mu.Unlock()
	if refused {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch {
	case strings.HasPrefix(r.URL.Path, "/master"):
		fmt.Fprint(w, f.master(f.srv.URL))
	case strings.HasSuffix(r.URL.Path, ".m3u8"):
		name := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/"), ".m3u8")
		fmt.Fprintf(w, "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\n%s/seg/%s-0.ts\n", f.srv.URL, name)
	case strings.HasPrefix(r.URL.Path, "/seg/"):
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write([]byte{0x47, 0, 0, 0})
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeHLS) setRefused(path string, v bool) {
	f.mu.Lock()
	f.refuse[path] = v
	f.mu.Unlock()
}

func (f *fakeHLS) count(path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hits[path]
}

func simpleMaster(base string) string {
	return "#EXTM3U\n#EXT-X-MEDIA:URI=\"" + base + "/a234.m3u8\",TYPE=AUDIO,GROUP-ID=\"234\",DEFAULT=YES\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=6,CODECS=\"avc1.4D401E,mp4a.40.2\",RESOLUTION=640x360,AUDIO=\"234\"\n" + base + "/v230.m3u8\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"vp09.00.31.08,mp4a.40.2\",RESOLUTION=1280x720,AUDIO=\"234\"\n" + base + "/v612.m3u8\n"
}

// playerHLS is a player response with no muxed format and hlsManifestUrl master.
func playerHLS(master string, live bool) string {
	b, _ := json.Marshal(map[string]interface{}{
		"playabilityStatus": map[string]string{"status": "OK"},
		"videoDetails":      map[string]bool{"isLive": live},
		"streamingData":     map[string]interface{}{"hlsManifestUrl": master, "adaptiveFormats": []interface{}{}},
	})
	return string(b)
}

func resetHLSCache(t *testing.T) {
	ytHLSMu.Lock()
	ytHLSMasters = map[string]ytHLSMaster{}
	ytHLSMu.Unlock()
	t.Cleanup(func() {
		ytHLSMu.Lock()
		ytHLSMasters = map[string]ytHLSMaster{}
		ytHLSMu.Unlock()
	})
}

// No progressive file anywhere: VISIONOS's HLS is the answer, through /ythls.
func TestResolveVideoAsHLS(t *testing.T) {
	resetHLSCache(t)
	hls := newFakeHLS(t, simpleMaster)
	for _, live := range []bool{false, true} {
		it := &fakeInnerTube{reply: map[string]interface{}{"VISIONOS": playerHLS(hls.srv.URL+"/master", live)}}
		withFakeYouTube(t, it)
		v, err := (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 0)
		want := videoStream{URL: "http://127.0.0.1:8730/ythls?id=vid&h=720", Protocol: "hls", Height: 360, Heights: []int{360}, Live: live}
		if err != nil || !reflect.DeepEqual(v, want) {
			t.Fatalf("live %v: %+v, %v; want %+v", live, v, err, want)
		}
		if got := it.seen(); !reflect.DeepEqual(got, []string{"VISIONOS"}) {
			t.Fatalf("clients asked %v", got)
		}
		if m, ok := ytHLSGet("vid"); !ok || m.url != hls.srv.URL+"/master" || m.live != live {
			t.Fatalf("cache %+v %v", m, ok)
		}
	}
	// The video and audio playlists and the first segment were checked.
	for _, p := range []string{"/v230.m3u8", "/a234.m3u8", "/seg/v230-0.ts", "/seg/a234-0.ts"} {
		if hls.count(p) == 0 {
			t.Errorf("%s never fetched", p)
		}
	}
	if hls.count("/v612.m3u8") != 0 {
		t.Error("the VP9 variant was fetched")
	}

	// Asked for more than 720: 720.
	tall := newFakeHLS(t, func(base string) string { return strings.ReplaceAll(vodMaster, "https://m.example", base) })
	withFakeYouTube(t, &fakeInnerTube{reply: map[string]interface{}{"VISIONOS": playerHLS(tall.srv.URL+"/master", false)}})
	v, err := (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 1080)
	if err != nil || v.Height != 720 || v.URL != "http://127.0.0.1:8730/ythls?id=vid&h=720" || !reflect.DeepEqual(v.Heights, []int{720, 360, 240}) {
		t.Fatalf("1080 asked: %+v, %v", v, err)
	}
	// Asked for less: that, with the same heights to choose from.
	v, err = (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 240)
	if err != nil || v.Height != 240 || v.URL != "http://127.0.0.1:8730/ythls?id=vid&h=240" || !reflect.DeepEqual(v.Heights, []int{720, 360, 240}) {
		t.Fatalf("240 asked: %+v, %v", v, err)
	}
	if tall.count("/v270.m3u8") != 0 {
		t.Error("the 1080p variant was fetched")
	}
}

// A client whose HLS segments are refused (ANDROID_VR's live HLS) or whose master has
// no H.264 is passed over for the next.
func TestResolveVideoHLSFallsBack(t *testing.T) {
	resetHLSCache(t)
	bad := newFakeHLS(t, simpleMaster)
	bad.setRefused("/seg/v230-0.ts", true)
	vp9 := newFakeHLS(t, func(base string) string {
		return "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"vp09.00.31.08,mp4a.40.2\",RESOLUTION=1280x720\n" + base + "/v612.m3u8\n"
	})
	good := newFakeHLS(t, simpleMaster)
	it := &fakeInnerTube{reply: map[string]interface{}{
		"VISIONOS":                       playerHLS(bad.srv.URL+"/master", true),
		"ANDROID_VR":                     playerHLS(vp9.srv.URL+"/master", true),
		"TVHTML5_SIMPLY_EMBEDDED_PLAYER": playerHLS(good.srv.URL+"/master", true),
	}}
	withFakeYouTube(t, it)
	v, err := (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 720)
	if err != nil || v.Protocol != "hls" || !v.Live {
		t.Fatalf("%+v, %v", v, err)
	}
	if m, _ := ytHLSGet("vid"); m.url != good.srv.URL+"/master" {
		t.Fatalf("cached %q", m.url)
	}
	if got := it.seen(); !reflect.DeepEqual(got, []string{"VISIONOS", "ANDROID_VR", "TVHTML5_SIMPLY_EMBEDDED_PLAYER"}) {
		t.Fatalf("clients asked %v", got)
	}
}

// A progressive file that plays still comes first, as "progressive".
func TestResolveVideoProgressiveBeforeHLS(t *testing.T) {
	resetHLSCache(t)
	gv := httptest.NewServer(&googlevideo{size: 3 << 20})
	defer gv.Close()
	hls := newFakeHLS(t, simpleMaster)
	resp := strings.Replace(playerHLS(hls.srv.URL+"/master", false), `"adaptiveFormats":[]`,
		`"adaptiveFormats":[],"formats":[{"itag":18,"height":360,"mimeType":"video/mp4","url":"`+gv.URL+`/p18"}]`, 1)
	withFakeYouTube(t, &fakeInnerTube{reply: map[string]interface{}{"VISIONOS": resp}})
	v, err := (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 0)
	if err != nil || !reflect.DeepEqual(v, videoStream{URL: gv.URL + "/p18", Protocol: "progressive", Height: 360, Heights: []int{360}}) {
		t.Fatalf("%+v, %v", v, err)
	}
	if hls.count("/master") != 0 {
		t.Error("HLS asked although the progressive file plays")
	}
}

func TestResolveVideoNoH264IsAnError(t *testing.T) {
	resetHLSCache(t)
	vp9 := newFakeHLS(t, func(base string) string {
		return "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,CODECS=\"vp09.00.31.08\",RESOLUTION=1280x720\n" + base + "/v612.m3u8\n"
	})
	reply := map[string]interface{}{}
	for _, c := range itPlayerClients {
		reply[c.name] = playerHLS(vp9.srv.URL+"/master", false)
	}
	withFakeYouTube(t, &fakeInnerTube{reply: reply})
	_, err := (&youtubeProvider{}).StreamVideo(context.Background(), "vid", 0)
	if err == nil || !strings.Contains(err.Error(), "no H.264 variant") {
		t.Fatalf("err %v", err)
	}
}

func getYtHLS(t *testing.T, q string) (int, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	handleYtHLS(rec, httptest.NewRequest(http.MethodGet, "/ythls?"+q, nil))
	b, _ := io.ReadAll(rec.Body)
	if rec.Code == http.StatusOK && rec.Header().Get("Content-Type") != "application/vnd.apple.mpegurl" {
		t.Errorf("Content-Type %q", rec.Header().Get("Content-Type"))
	}
	return rec.Code, string(b)
}

func stubHLSResolve(t *testing.T, fn func(id string, h int) error) *int {
	t.Helper()
	calls := 0
	old := ytHLSResolve
	ytHLSResolve = func(ctx context.Context, id string, h int) error { calls++; return fn(id, h) }
	t.Cleanup(func() { ytHLSResolve = old })
	return &calls
}

// /ythls serves the cut master of the cached URL, no taller than h.
func TestYtHLSServesCutMaster(t *testing.T) {
	resetHLSCache(t)
	hls := newFakeHLS(t, func(string) string { return vodMaster })
	ytHLSPut("vid", hls.srv.URL+"/master", false)
	calls := stubHLSResolve(t, func(string, int) error { return fmt.Errorf("not expected") })
	code, body := getYtHLS(t, "id=vid&h=360")
	if code != 200 || len(hlsVariantURIs(body)) != 2 || strings.Contains(body, "vp09") || *calls != 0 {
		t.Fatalf("%d (resolves %d)\n%s", code, *calls, body)
	}
	// h missing or over the limit: 720.
	_, body = getYtHLS(t, "id=vid&h=4320")
	if len(hlsVariantURIs(body)) != 3 {
		t.Fatalf("h=4320:\n%s", body)
	}
	if code, _ := getYtHLS(t, "h=720"); code != http.StatusBadRequest {
		t.Fatalf("no id: %d", code)
	}
}

// An expired master (403) is resolved again once; a second refusal is a 502.
func TestYtHLSReresolvesExpiredMaster(t *testing.T) {
	resetHLSCache(t)
	hls := newFakeHLS(t, simpleMaster)
	hls.setRefused("/master-old", true)
	ytHLSPut("vid", hls.srv.URL+"/master-old", false)
	calls := stubHLSResolve(t, func(id string, h int) error {
		if id != "vid" || h != 720 {
			return fmt.Errorf("resolve %s %d", id, h)
		}
		ytHLSPut(id, hls.srv.URL+"/master-new", false)
		return nil
	})
	code, body := getYtHLS(t, "id=vid")
	if code != 200 || *calls != 1 || !strings.Contains(body, "/v230.m3u8") {
		t.Fatalf("%d, %d resolves\n%s", code, *calls, body)
	}

	hls.setRefused("/master-new", true)
	calls = stubHLSResolve(t, func(id string, h int) error {
		ytHLSPut(id, hls.srv.URL+"/master-new", false)
		return nil
	})
	if code, _ := getYtHLS(t, "id=vid"); code != http.StatusBadGateway || *calls != 1 {
		t.Fatalf("refused twice: %d, %d resolves", code, *calls)
	}
}

// Nothing cached (the service restarted): /ythls resolves first.
func TestYtHLSResolvesWhenNotCached(t *testing.T) {
	resetHLSCache(t)
	hls := newFakeHLS(t, simpleMaster)
	calls := stubHLSResolve(t, func(id string, h int) error {
		ytHLSPut(id, hls.srv.URL+"/master", false)
		return nil
	})
	if code, _ := getYtHLS(t, "id=vid&h=480"); code != 200 || *calls != 1 {
		t.Fatalf("%d, %d resolves", code, *calls)
	}
	stubHLSResolve(t, func(string, int) error { return fmt.Errorf("gone") })
	if code, _ := getYtHLS(t, "id=other"); code != http.StatusBadGateway {
		t.Fatalf("resolve failing: %d", code)
	}
}

// videoProvider answers resolveVideo with a canned stream.
type videoProvider struct {
	fakeProvider
	got int // maxHeight asked for
}

func (v *videoProvider) StreamVideo(ctx context.Context, trackID string, maxHeight int) (videoStream, error) {
	v.got = maxHeight
	if trackID == "fail" {
		return videoStream{}, fmt.Errorf("no video")
	}
	return videoStream{URL: "http://127.0.0.1:8730/ythls?id=" + trackID + "&h=720", Protocol: "hls", Height: 720, Heights: []int{720, 480}, Live: true}, nil
}

func TestResolveVideoRoute(t *testing.T) {
	vp := &videoProvider{fakeProvider: fakeProvider{id: "youtube"}}
	withProviders(t, vp, &fakeProvider{id: "tidal"})
	post := func(provider, body string) (int, map[string]interface{}) {
		rec := httptest.NewRecorder()
		handleProviderRoute(rec, httptest.NewRequest(http.MethodPost, "/provider/"+provider+"/resolveVideo", strings.NewReader(body)))
		out := map[string]interface{}{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	code, out := post("youtube", `{"trackId":"abc","maxHeight":480}`)
	want := map[string]interface{}{"url": "http://127.0.0.1:8730/ythls?id=abc&h=720", "protocol": "hls", "height": 720.0,
		"heights": []interface{}{720.0, 480.0}, "live": true}
	if code != 200 || !reflect.DeepEqual(out, want) || vp.got != 480 {
		t.Fatalf("%d %v (maxHeight %d)", code, out, vp.got)
	}
	if code, _ := post("youtube", `{"trackId":"fail"}`); code != http.StatusBadGateway {
		t.Fatalf("failing: %d", code)
	}
	if code, _ := post("tidal", `{"trackId":"x"}`); code != http.StatusConflict {
		t.Fatalf("no video: %d", code)
	}
}
