package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// keptProvider is a provider whose tracks may be kept: /<trackId> of base.
type keptProvider struct{ base string }

func (p *keptProvider) ID() string   { return "kept" }
func (p *keptProvider) Name() string { return "Kept" }
func (p *keptProvider) Search(context.Context, string, int) ([]providerTrack, error) {
	return nil, nil
}
func (p *keptProvider) StreamURL(_ context.Context, id string) (string, error) {
	return p.base + "/" + id, nil
}
func (p *keptProvider) openDownload(ctx context.Context, id string) (*http.Response, error) {
	return openURLDownload(ctx, p.Name(), p.base+"/"+id)
}

// streamOnly is a provider whose tracks only play.
type streamOnly struct{ keptProviderBase }
type keptProviderBase struct{}

func (keptProviderBase) ID() string   { return "streamonly" }
func (keptProviderBase) Name() string { return "Stream Only" }
func (keptProviderBase) Search(context.Context, string, int) ([]providerTrack, error) {
	return nil, nil
}
func (keptProviderBase) StreamURL(context.Context, string) (string, error) {
	return "http://127.0.0.1:1/x", nil
}

type trackEnv struct {
	mux   *http.ServeMux
	music string
	state string
	g     *gatedMedia
	free  atomic.Uint64
	srv   *httptest.Server
	// What the server says each file is.
	ctype atomic.Value
	disp  atomic.Value
}

// useTracks is a store over a temporary music folder, with the providers
// "kept" (gated files, as podcastdownload_test.go's) and "streamonly".
func useTracks(t *testing.T) *trackEnv {
	t.Helper()
	e := &trackEnv{music: filepath.Join(t.TempDir(), "Music"), state: filepath.Join(t.TempDir(), "downloads.json"), g: newGatedMedia()}
	e.free.Store(1 << 40)
	e.ctype.Store("audio/flac")
	e.disp.Store("")
	e.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		e.g.mu.Lock()
		e.g.started[name] = true
		code := e.g.status[name]
		e.g.mu.Unlock()
		if code != 0 {
			http.Error(w, "no", code)
			return
		}
		if name == "empty" { // a file of no bytes, its length not said
			w.Header().Set("Content-Type", "audio/flac")
			w.(http.Flusher).Flush()
			return
		}
		w.Header().Set("Content-Length", "1000")
		w.Header().Set("Content-Type", e.ctype.Load().(string))
		if d := e.disp.Load().(string); d != "" {
			w.Header().Set("Content-Disposition", d)
		}
		_, _ = w.Write([]byte(strings.Repeat("a", 400)))
		w.(http.Flusher).Flush()
		select {
		case <-e.g.gate(name):
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte(strings.Repeat("b", 600)))
	}))
	old := struct {
		path, dir string
		free      func(string) (uint64, error)
		http      *http.Client
		stall     time.Duration
		store     *trackStore
		refresh   func()
	}{trackStatePath, trackFilesDir, podcastFreeSpace, trackDLHTTP, podcastStall, tracks, trackRefreshAccounts}
	trackStatePath, trackFilesDir = e.state, e.music
	podcastFreeSpace = func(string) (uint64, error) { return e.free.Load(), nil }
	trackDLHTTP = &http.Client{Timeout: 30 * time.Second}
	podcastStall = 10 * time.Second
	trackRefreshAccounts = func() {}
	tracks = newTrackStore(e.state)
	registerProvider(&keptProvider{base: e.srv.URL})
	registerProvider(&streamOnly{})
	e.mux = http.NewServeMux()
	registerTrackRoutes(e.mux)
	e.mux.HandleFunc("/provider/", handleProviderRoute)
	e.mux.HandleFunc("/providers", handleProviders)
	t.Cleanup(func() {
		tracks.close()
		e.srv.Close()
		providersMu.Lock()
		delete(providers, "kept")
		delete(providers, "streamonly")
		providersMu.Unlock()
		trackStatePath, trackFilesDir, podcastFreeSpace, trackDLHTTP = old.path, old.dir, old.free, old.http
		podcastStall, tracks, trackRefreshAccounts = old.stall, old.store, old.refresh
	})
	return e
}

func (e *trackEnv) call(t *testing.T, method, path string, body interface{}) (int, map[string]interface{}) {
	t.Helper()
	pe := &podEnv{mux: e.mux}
	return pe.call(t, method, path, body)
}

func (e *trackEnv) post(t *testing.T, path string, body interface{}) map[string]interface{} {
	t.Helper()
	code, out := e.call(t, http.MethodPost, path, body)
	if code != http.StatusOK {
		t.Fatalf("POST %s: %d %v", path, code, out)
	}
	return out
}

// downloads is GET /downloads' list.
func (e *trackEnv) downloads(t *testing.T) []map[string]interface{} {
	t.Helper()
	code, out := e.call(t, http.MethodGet, "/downloads", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /downloads: %d %v", code, out)
	}
	return list(out["downloads"])
}

func (e *trackEnv) one(t *testing.T, id string) map[string]interface{} {
	t.Helper()
	for _, d := range e.downloads(t) {
		if d["id"] == id {
			return d
		}
	}
	return nil
}

// until waits for id to be in state.
func (e *trackEnv) until(t *testing.T, id, state string) map[string]interface{} {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		d := e.one(t, id)
		if d != nil && d["state"] == state {
			return d
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s is %v, not %s", id, d, state)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (e *trackEnv) start(t *testing.T, track string, more map[string]interface{}) map[string]interface{} {
	t.Helper()
	body := map[string]interface{}{"trackId": track, "title": "Song " + track, "artist": "Ana Ray", "album": "Red Sky"}
	for k, v := range more {
		body[k] = v
	}
	return e.post(t, "/provider/kept/download", body)["download"].(map[string]interface{})
}

func TestTrackDownloadProgressAndDone(t *testing.T) {
	e := useTracks(t)
	d := e.start(t, "t1", map[string]interface{}{"track": 3})
	if d["id"] != "kept:t1" || (d["state"] != "queued" && d["state"] != "downloading") {
		t.Fatalf("started as %v", d)
	}
	// Halfway: 400 of 1000 bytes, a part file and no file of the name.
	deadline := time.Now().Add(10 * time.Second)
	for {
		d = e.one(t, "kept:t1")
		if d["state"] == "downloading" && d["bytes"].(float64) == 400 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no progress: %v", d)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if d["progress"].(float64) != 0.4 || d["size"].(float64) != 1000 {
		t.Errorf("progress %v", d)
	}
	final := filepath.Join(e.music, "Ana Ray", "Red Sky", "03 Song t1.flac")
	if _, err := os.Stat(final + ".part"); err != nil {
		t.Errorf("no part file: %v", err)
	}
	if _, err := os.Stat(final); err == nil {
		t.Error("the file is there before it is whole")
	}
	// Not resolved from the file yet.
	if u := e.post(t, "/provider/kept/resolve", map[string]string{"trackId": "t1"})["url"]; u != e.srv.URL+"/t1" {
		t.Errorf("resolved to %v while downloading", u)
	}
	e.g.release("t1")
	d = e.until(t, "kept:t1", "done")
	if d["path"] != final || d["progress"].(float64) != 1 || d["bytes"].(float64) != 1000 {
		t.Errorf("done as %v", d)
	}
	b, err := os.ReadFile(final)
	if err != nil || string(b) != strings.Repeat("a", 400)+strings.Repeat("b", 600) {
		t.Errorf("file: %v, %d bytes", err, len(b))
	}
	if _, err := os.Stat(final + ".part"); err == nil {
		t.Error("the part file stayed")
	}
	// It plays from the file now.
	r := e.post(t, "/provider/kept/resolve", map[string]string{"trackId": "t1"})
	if r["url"] != (&url.URL{Scheme: "file", Path: final}).String() || r["downloaded"] != true {
		t.Errorf("resolved to %v", r)
	}
	// Asked for again: as it is, nothing fetched.
	if d := e.start(t, "t1", nil); d["state"] != "done" {
		t.Errorf("again: %v", d)
	}
}

func TestTrackDownloadProvidersSayWhoMayBeKept(t *testing.T) {
	e := useTracks(t)
	_, out := e.call(t, http.MethodGet, "/providers", nil)
	got := map[string]bool{}
	for _, p := range list(out["providers"]) {
		got[p["id"].(string)] = p["download"] == true
	}
	if !got["kept"] || got["streamonly"] {
		t.Errorf("download flags: %v", got)
	}
	code, out := e.call(t, http.MethodPost, "/provider/streamonly/download", map[string]string{"trackId": "x"})
	if code != http.StatusConflict || !strings.Contains(out["error"].(string), "Stream Only") {
		t.Errorf("stream only: %d %v", code, out)
	}
	if code, _ := e.call(t, http.MethodPost, "/provider/kept/download", map[string]string{}); code != http.StatusBadRequest {
		t.Errorf("no trackId: %d", code)
	}
	if code, _ := e.call(t, http.MethodGet, "/provider/kept/download", nil); code != http.StatusMethodNotAllowed {
		t.Errorf("GET: %d", code)
	}
	if len(e.downloads(t)) != 0 {
		t.Error("something was queued")
	}
}

// The registered services that only stream must never be kept.
func TestTrackDownloadOnlyWhereAllowed(t *testing.T) {
	for _, p := range []MusicProvider{&spotifyProvider{}, &youtubeProvider{}, &soundcloudProvider{}, &deezerProvider{},
		&qobuzProvider{}, &tidalProvider{}, &appleProvider{}, newRadioProvider()} {
		if _, ok := p.(trackDownloader); ok {
			t.Errorf("%s may be downloaded", p.ID())
		}
	}
	for _, p := range []MusicProvider{&archiveProvider{}, newJamendoProvider(), &subsonicProvider{}, &mediaBrowserProvider{}, &plexMusicProvider{}} {
		if _, ok := p.(trackDownloader); !ok {
			t.Errorf("%T may not be downloaded", p)
		}
	}
}

// A download stopped leaves no empty artist and album folders behind (seen
// on a Q25: "Unknown Artist" stayed).
func TestTrackDownloadCancelLeavesNoEmptyFolders(t *testing.T) {
	e := useTracks(t)
	e.start(t, "t1", nil)
	e.until(t, "kept:t1", "downloading")
	artist := filepath.Join(e.music, "Ana Ray")
	gone := func(p string, want bool, what string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for {
			_, err := os.Stat(p)
			if os.IsNotExist(err) == want {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal(what)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	gone(filepath.Join(artist, "Red Sky", "Song t1.flac.part"), false, "no part file")
	e.post(t, "/downloads/cancel", map[string]string{"id": "kept:t1"})
	gone(artist, true, "the emptied folders stayed")
	if _, err := os.Stat(e.music); err != nil {
		t.Errorf("the music folder went too: %v", err)
	}
}

func TestTrackDownloadCancel(t *testing.T) {
	e := useTracks(t)
	e.start(t, "t1", nil)
	e.start(t, "t2", nil)
	e.start(t, "t3", nil) // waits: two at once
	e.until(t, "kept:t1", "downloading")
	e.until(t, "kept:t2", "downloading")
	if d := e.one(t, "kept:t3"); d["state"] != "queued" {
		t.Fatalf("third: %v", d)
	}
	part := filepath.Join(e.music, "Ana Ray", "Red Sky", "Song t1.flac.part")
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(part); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no part file")
		}
		time.Sleep(5 * time.Millisecond)
	}
	e.post(t, "/downloads/cancel", map[string]string{"id": "kept:t1"})
	if e.one(t, "kept:t1") != nil {
		t.Error("the cancelled download is still listed")
	}
	// The third takes its place.
	e.until(t, "kept:t3", "downloading")
	deadline = time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(part); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the part file stayed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// A done one is not cancelled away.
	e.g.release("t2")
	d := e.until(t, "kept:t2", "done")
	e.post(t, "/downloads/cancel", map[string]string{"id": "kept:t2"})
	if e.one(t, "kept:t2") == nil {
		t.Error("cancel forgot a done download")
	}
	if _, err := os.Stat(d["path"].(string)); err != nil {
		t.Errorf("cancel removed a done file: %v", err)
	}
	if code, _ := e.call(t, http.MethodPost, "/downloads/cancel", map[string]string{"id": "kept:nope"}); code != http.StatusNotFound {
		t.Errorf("unknown id: %d", code)
	}
	e.g.release("t3")
	e.until(t, "kept:t3", "done")
}

func TestTrackDownloadDelete(t *testing.T) {
	e := useTracks(t)
	e.g.release("t1")
	e.g.release("t2")
	e.start(t, "t1", nil)
	e.start(t, "t2", map[string]interface{}{"album": "Other"})
	p1 := e.until(t, "kept:t1", "done")["path"].(string)
	p2 := e.until(t, "kept:t2", "done")["path"].(string)
	// A song of the user's own beside the first.
	own := filepath.Join(filepath.Dir(p1), "own.mp3")
	if err := os.WriteFile(own, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	e.post(t, "/downloads/delete", map[string]string{"id": "kept:t1"})
	e.post(t, "/downloads/delete", map[string]string{"id": "kept:t2"})
	if len(e.downloads(t)) != 0 {
		t.Error("deleted downloads are still listed")
	}
	if _, err := os.Stat(p1); !os.IsNotExist(err) {
		t.Errorf("the file stayed: %v", err)
	}
	if _, err := os.Stat(own); err != nil {
		t.Errorf("the user's own song went: %v", err)
	}
	// The album left empty goes, the artist's folder with the other album stays, and the music folder.
	if _, err := os.Stat(filepath.Dir(p2)); !os.IsNotExist(err) {
		t.Errorf("the empty album folder stayed: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(p1)); err != nil {
		t.Errorf("the album with the user's song went: %v", err)
	}
	if u := e.post(t, "/provider/kept/resolve", map[string]string{"trackId": "t1"})["url"]; u != e.srv.URL+"/t1" {
		t.Errorf("resolved to %v after the delete", u)
	}
}

func TestTrackDownloadDeleteLeavesTheMusicFolder(t *testing.T) {
	e := useTracks(t)
	e.g.release("t1")
	e.start(t, "t1", nil)
	e.until(t, "kept:t1", "done")
	e.post(t, "/downloads/delete", map[string]string{"id": "kept:t1"})
	if _, err := os.Stat(e.music); err != nil {
		t.Errorf("the music folder went: %v", err)
	}
	if _, err := os.Stat(filepath.Join(e.music, "Ana Ray")); !os.IsNotExist(err) {
		t.Errorf("the empty artist folder stayed: %v", err)
	}
}

// A path in the state file that is not in the music folder is never removed
// or played.
func TestTrackDownloadPathOutsideIsLeftAlone(t *testing.T) {
	e := useTracks(t)
	outside := filepath.Join(t.TempDir(), "keep.mp3")
	if err := os.WriteFile(outside, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	inside := filepath.Join(e.music, "a.mp3")
	if err := os.MkdirAll(e.music, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, inside); err != nil {
		t.Fatal(err)
	}
	for i, p := range []string{outside, inside, filepath.Join(e.music, "..", filepath.Base(filepath.Dir(outside)), "keep.mp3"), e.music} {
		id := "kept:x" + string(rune('0'+i))
		tracks.mu.Lock()
		tracks.items[id] = &tdEntry{Provider: "kept", TrackID: id[5:], State: dlDone, Path: p}
		tracks.mu.Unlock()
		if u := tracks.fileURL("kept", id[5:]); u != "" {
			t.Errorf("%s plays as %s", p, u)
		}
		e.post(t, "/downloads/delete", map[string]string{"id": id})
	}
	if _, err := os.Stat(outside); err != nil {
		t.Errorf("a file outside the music folder was removed: %v", err)
	}
	if _, err := os.Stat(e.music); err != nil {
		t.Errorf("the music folder was removed: %v", err)
	}
}

func TestTrackDownloadFailsAndIsTriedAgain(t *testing.T) {
	e := useTracks(t)
	e.g.mu.Lock()
	e.g.status["t1"] = http.StatusNotFound
	e.g.mu.Unlock()
	e.start(t, "t1", nil)
	d := e.until(t, "kept:t1", "failed")
	if !strings.Contains(d["error"].(string), "HTTP 404") {
		t.Errorf("error: %v", d["error"])
	}
	if strings.Contains(d["error"].(string), e.srv.URL) {
		t.Errorf("the error names the address: %v", d["error"])
	}
	e.g.mu.Lock()
	delete(e.g.status, "t1")
	e.g.mu.Unlock()
	e.g.release("t1")
	e.start(t, "t1", nil)
	if d := e.until(t, "kept:t1", "done"); d["error"] != nil {
		t.Errorf("done with an error: %v", d)
	}
}

func TestTrackDownloadEmptyFileFails(t *testing.T) {
	e := useTracks(t)
	e.start(t, "empty", nil)
	d := e.until(t, "kept:empty", "failed")
	if !strings.Contains(d["error"].(string), "broke off") {
		t.Errorf("error: %v", d["error"])
	}
	if list, _ := os.ReadDir(filepath.Join(e.music, "Ana Ray", "Red Sky")); len(list) != 0 {
		t.Errorf("something was kept: %v", list)
	}
}

func TestTrackDownloadNoSpace(t *testing.T) {
	e := useTracks(t)
	e.free.Store(podcastSpaceMargin - 1)
	code, out := e.call(t, http.MethodPost, "/provider/kept/download", map[string]string{"trackId": "t1"})
	if code != http.StatusInsufficientStorage {
		t.Fatalf("no room: %d %v", code, out)
	}
	// Room for the margin but not for the file as well: it fails once its size is known.
	e.free.Store(podcastSpaceMargin + 999)
	e.start(t, "t1", nil)
	d := e.until(t, "kept:t1", "failed")
	if !strings.Contains(d["error"].(string), "free space") {
		t.Errorf("error: %v", d["error"])
	}
	if list, _ := os.ReadDir(filepath.Join(e.music, "Ana Ray", "Red Sky")); len(list) != 0 {
		t.Errorf("something was written: %v", list)
	}
}

func TestTrackDownloadStateIsKept(t *testing.T) {
	e := useTracks(t)
	e.g.release("t1")
	e.start(t, "t1", nil)
	done := e.until(t, "kept:t1", "done")
	e.start(t, "t2", nil)
	e.until(t, "kept:t2", "downloading")
	e.start(t, "t3", nil)
	e.start(t, "t4", nil)
	e.until(t, "kept:t3", "downloading")
	// The service ends: what ran is queued again at the next start.
	tracks.close()
	b, err := os.ReadFile(e.state)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), e.srv.URL) {
		t.Error("the state file holds an address")
	}
	e.g.release("t2")
	e.g.release("t3")
	e.g.release("t4")
	tracks = loadTrackStore(e.state)
	tracks.mu.Lock()
	queue := strings.Join(tracks.queue, " ")
	tracks.kickLocked()
	tracks.mu.Unlock()
	if queue != "kept:t2 kept:t3 kept:t4" {
		t.Errorf("queued again as %q", queue)
	}
	for _, id := range []string{"kept:t2", "kept:t3", "kept:t4"} {
		e.until(t, id, "done")
	}
	if d := e.one(t, "kept:t1"); d == nil || d["path"] != done["path"] {
		t.Errorf("the done one after the restart: %v", d)
	}
	// Its file removed by the user: forgotten, and asked for anew it downloads again.
	if err := os.Remove(done["path"].(string)); err != nil {
		t.Fatal(err)
	}
	if e.one(t, "kept:t1") != nil {
		t.Error("a download whose file is gone is still listed")
	}
	e.start(t, "t1", nil)
	e.until(t, "kept:t1", "done")
}

func TestTrackDownloadBadStateFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "downloads.json")
	if err := os.WriteFile(path, []byte("{nope"), 0o600); err != nil {
		t.Fatal(err)
	}
	if s := loadTrackStore(path); len(s.items) != 0 {
		t.Error("items from a broken file")
	}
	if _, err := os.Stat(path + ".bad"); err != nil {
		t.Errorf("the broken file was not kept aside: %v", err)
	}
	// Entries that are not downloads are left out.
	_ = os.WriteFile(path, []byte(`{"downloads":[null,{"provider":"","trackId":"a","state":"done"},
		{"provider":"a:b","trackId":"a","state":"done"},{"provider":"kept","trackId":"a","state":"odd"},
		{"provider":"kept","trackId":"b","state":"done","path":"/x"},{"provider":"kept","trackId":"b","state":"failed"}]}`), 0o600)
	s := loadTrackStore(path)
	if len(s.items) != 1 || s.items["kept:b"] == nil || s.items["kept:b"].State != dlDone {
		t.Errorf("items: %v", s.items)
	}
}

func TestTrackDest(t *testing.T) {
	old := trackFilesDir
	trackFilesDir = filepath.Join(t.TempDir(), "Music")
	defer func() { trackFilesDir = old }()
	for _, c := range []struct {
		e         tdEntry
		dir, stem string
	}{
		{tdEntry{Title: "Song", Artist: "Ana", Album: "Sky", Track: 7}, "Ana/Sky", "07 Song"},
		{tdEntry{Title: "Song", Artist: "Ana", Album: "Sky", Track: 7, Disc: 1}, "Ana/Sky", "07 Song"},
		{tdEntry{Title: "Song", Artist: "Ana", Album: "Sky", Track: 12, Disc: 2}, "Ana/Sky", "2-12 Song"},
		{tdEntry{Title: "Song", Artist: "Ana"}, "Ana", "Song"},
		{tdEntry{}, "Unknown Artist", "Track"},
		{tdEntry{Title: "../../etc/passwd", Artist: "..", Album: "a/b\\c"}, "Unknown Artist/a-b-c", "-..-etc-passwd"},
		{tdEntry{Title: `What? "Yes": <1>|*`, Artist: "AC/DC", Album: " . "}, "AC-DC", "What 'Yes' - 1-"},
	} {
		dir, stem := trackDest(&c.e)
		if rel, _ := filepath.Rel(trackFilesDir, dir); rel != c.dir || stem != c.stem {
			t.Errorf("%+v: %q %q, want %q %q", c.e, rel, stem, c.dir, c.stem)
		}
	}
	// The music folder there already in other letters is the one used.
	lower := filepath.Join(filepath.Dir(trackFilesDir), "music")
	if err := os.Mkdir(lower, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := trackMusicDir(); got != lower {
		t.Errorf("music folder %q, want %q", got, lower)
	}
}

func TestTrackExt(t *testing.T) {
	for _, c := range []struct{ disp, addr, ctype, want string }{
		{"", "http://s/Audio/1/stream", "audio/flac", ".flac"},
		{"", "http://s/library/parts/1/2/file.M4A?x=1", "audio/mpeg", ".m4a"},
		{`attachment; filename="01 - Song.opus"`, "http://s/rest/download.view", "application/octet-stream", ".opus"},
		{`attachment; filename="evil.sh"`, "http://s/a.php", "audio/ogg; codecs=vorbis", ".ogg"},
		{"", "http://s/a", "application/ogg", ".ogg"},
		{"", "http://s/a.exe", "video/mp4", ".mp3"},
		{"", "http://s/a", "", ".mp3"},
	} {
		req, _ := http.NewRequest(http.MethodGet, c.addr, nil)
		resp := &http.Response{Header: http.Header{}, Request: req}
		resp.Header.Set("Content-Type", c.ctype)
		if c.disp != "" {
			resp.Header.Set("Content-Disposition", c.disp)
		}
		if got := trackExt(resp); got != c.want {
			t.Errorf("%+v: %q", c, got)
		}
	}
}

func TestTrackDownloadNameFromTheServer(t *testing.T) {
	e := useTracks(t)
	e.ctype.Store("application/octet-stream")
	e.disp.Store(`attachment; filename="x.ogg"`)
	e.g.release("t1")
	e.g.release("t2")
	// Two tracks of one name: the second gets a number.
	e.start(t, "t1", map[string]interface{}{"title": "Same"})
	e.until(t, "kept:t1", "done")
	e.start(t, "t2", map[string]interface{}{"title": "Same"})
	d := e.until(t, "kept:t2", "done")
	if want := filepath.Join(e.music, "Ana Ray", "Red Sky", "Same (2).ogg"); d["path"] != want {
		t.Errorf("path %v, want %s", d["path"], want)
	}
}

func TestJamendoDownloadOf(t *testing.T) {
	answer := func(fields string) []byte {
		return []byte(`{"headers":{"status":"success","code":0},"results":[{"id":"1","audio":"https://j/stream/1"` + fields + `}]}`)
	}
	if u, err := jamendoDownloadOf(answer(`,"audiodownload":"https://j/dl/1","audiodownload_allowed":true`), "1"); err != nil || u != "https://j/dl/1" {
		t.Errorf("allowed: %q %v", u, err)
	}
	if u, err := jamendoDownloadOf(answer(`,"audiodownload":"https://j/dl/1","audiodownload_allowed":false`), "1"); err == nil {
		t.Errorf("not allowed: %q", u)
	}
	if u, err := jamendoDownloadOf(answer(`,"audiodownload":""`), "1"); err != nil || u != "https://j/stream/1" {
		t.Errorf("no download address: %q %v", u, err)
	}
	if _, err := jamendoDownloadOf([]byte(`{"headers":{"status":"success"},"results":[]}`), "1"); err == nil {
		t.Error("no result is no error")
	}
	if _, err := jamendoDownloadOf(answer(`,"audio":"file:///etc/passwd"`), "1"); err == nil {
		t.Error("an address that is no link was taken")
	}
}

// Subsonic: "download" for those who may, else "stream".
func TestSubsonicOpenDownload(t *testing.T) {
	asked := []string{}
	mayDownload := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, strings.TrimPrefix(r.URL.Path, "/rest/"))
		if r.URL.Query().Get("id") != "s1" || r.URL.Query().Get("u") != ssUser {
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/download.view") && !mayDownload {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"subsonic-response": map[string]interface{}{
				"status": "failed", "error": map[string]interface{}{"code": 50, "message": "not authorized to download"}}})
			return
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte(r.URL.Path))
	}))
	defer srv.Close()
	old := trackDLHTTP
	trackDLHTTP = &http.Client{Timeout: 10 * time.Second}
	defer func() { trackDLHTTP = old }()
	p := &subsonicProvider{cl: newSubsonicClient(ssCreds(srv.URL))}
	read := func() string {
		t.Helper()
		resp, err := p.openDownload(context.Background(), "s1")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b := make([]byte, 100)
		n, _ := resp.Body.Read(b)
		return string(b[:n])
	}
	if got := read(); got != "/rest/stream.view" || strings.Join(asked, " ") != "download.view stream.view" {
		t.Errorf("may not download: %q after %v", got, asked)
	}
	mayDownload, asked = true, nil
	if got := read(); got != "/rest/download.view" || len(asked) != 1 {
		t.Errorf("may download: %q after %v", got, asked)
	}
	// Refused both ways: the server's reason, not its address.
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"subsonic-response":{"status":"failed","error":{"code":70,"message":"Song not found"}}}`))
	}))
	defer srv2.Close()
	p = &subsonicProvider{cl: newSubsonicClient(ssCreds(srv2.URL))}
	if _, err := p.openDownload(context.Background(), "s1"); err == nil || !strings.Contains(err.Error(), "not found on the server") || strings.Contains(err.Error(), srv2.URL) {
		t.Errorf("refused: %v", err)
	}
}
