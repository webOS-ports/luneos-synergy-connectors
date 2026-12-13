package main

// Track downloads: a song of a service whose songs may be kept (the user's
// own Jellyfin, Emby, Plex or Subsonic server, the Internet Archive,
// Jamendo), as a file in the device's music:
//
//	/media/internal/Music/<artist>/<album>/<nn> <title>.<ext>
//
// The media indexer finds it there, so it is in the Music app's library as
// any other song and plays without a connection; /provider/<id>/resolve
// answers with the file while it is there.
//
// A provider says its tracks may be kept by implementing trackDownloader.
// The services that only let their music be streamed (Spotify, Deezer,
// Tidal, Qobuz, Apple Music, YouTube, SoundCloud) and the radio do not.
//
// As the podcasts' downloads (podcastdownload.go): two at once, the others
// wait; a file is written as <name>.part and renamed when it is whole; only
// a file this store wrote, still in the music folder, is ever removed.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	tracksFile     = spotifyDataDir + "/downloads.json"
	trackMaxActive = 2
	// The most downloads kept in the list, and the longest id and name taken.
	trackMaxKept = 20000
	trackMaxID   = 512
	trackMaxText = 500
)

// Variables for the tests.
var (
	trackStatePath = tracksFile
	trackFilesDir  = "/media/internal/Music"
	trackDLHTTP    = &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: 30 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
	}}
	// tracks is the store, once startTrackDownloads has run.
	tracks *trackStore
	// trackRefreshAccounts reads the Videos accounts' servers again.
	trackRefreshAccounts = func() { refreshMediaAccounts(true) }
)

// trackDownloader is an OPTIONAL provider capability: its tracks may be kept
// on the device. openDownload asks for the track's file and gives the answer
// (HTTP 200) whose body is the file; the caller closes it.
type trackDownloader interface {
	openDownload(ctx context.Context, trackID string) (*http.Response, error)
}

// openURLDownload fetches a file at a plain address (no sign-in).
func openURLDownload(ctx context.Context, who, addr string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, addr, nil)
	if err != nil {
		return nil, errors.New(who + ": the track has no web address")
	}
	req.Header.Set("User-Agent", podcastUserAgent)
	return doDownload(who, req)
}

// doDownload sends req; any answer but 200 is an error.
func doDownload(who string, req *http.Request) (*http.Response, error) {
	resp, err := trackDLHTTP.Do(req)
	if err != nil {
		return nil, mediaQuietErr(who, err)
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return nil, fmt.Errorf("%s does not allow this download", who)
		}
		return nil, fmt.Errorf("%s: the server answered HTTP %d", who, resp.StatusCode)
	}
	return resp, nil
}

// Jellyfin and Emby: the file as the server has it (static=true), the
// sign-in in a header.
func (p *mediaBrowserProvider) openDownload(ctx context.Context, trackID string) (*http.Response, error) {
	return openMediaDownload(ctx, p, trackID)
}

// Plex: the track's part, the file itself.
func (p *plexMusicProvider) openDownload(ctx context.Context, trackID string) (*http.Response, error) {
	return openMediaDownload(ctx, p, trackID)
}

func openMediaDownload(ctx context.Context, p mediaProxied, trackID string) (*http.Response, error) {
	req, err := p.streamRequest(ctx, trackID)
	if err != nil {
		return nil, fmt.Errorf("%s: %v", p.Name(), err)
	}
	resp, err := trackDLHTTP.Do(req)
	if err != nil {
		return nil, mediaQuietErr(p.Name(), err)
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		resp.Body.Close()
		return nil, mediaRefused(p.Name())
	case resp.StatusCode != http.StatusOK:
		resp.Body.Close()
		return nil, fmt.Errorf("%s: the server answered HTTP %d", p.Name(), resp.StatusCode)
	}
	return resp, nil
}

// Subsonic: "download" is the file as the server has it, for users who may
// download; "stream" (what plays, perhaps transcoded) for those who may not.
func (p *subsonicProvider) openDownload(ctx context.Context, trackID string) (*http.Response, error) {
	if trackID == "" {
		return nil, errors.New("no track id")
	}
	v := url.Values{}
	v.Set("id", trackID)
	var last error
	for _, method := range []string{"download", "stream"} {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cl.restURL(method, v), nil)
		if err != nil {
			return nil, errors.New("subsonic: bad server address")
		}
		resp, err := trackDLHTTP.Do(req)
		if err != nil {
			return nil, quietErr(method, err)
		}
		ct := resp.Header.Get("Content-Type")
		// A refusal comes back as a Subsonic answer instead of the file.
		refused := strings.HasPrefix(ct, "application/json") || strings.HasPrefix(ct, "text/xml") || strings.HasPrefix(ct, "application/xml")
		if resp.StatusCode == http.StatusOK && !refused {
			return resp, nil
		}
		last = fmt.Errorf("subsonic %s: the server answered HTTP %d", method, resp.StatusCode)
		if refused {
			last = fmt.Errorf("subsonic %s: the server refused", method)
			var env struct {
				R struct {
					Error *subsonicError `json:"error"`
				} `json:"subsonic-response"`
			}
			if b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10)); err == nil && json.Unmarshal(b, &env) == nil && env.R.Error != nil {
				last = fmt.Errorf("subsonic %s: %s", method, env.R.Error.Error())
			}
		}
		resp.Body.Close()
	}
	return nil, last
}

// The Internet Archive: the file that plays.
func (a *archiveProvider) openDownload(ctx context.Context, trackID string) (*http.Response, error) {
	addr, err := a.StreamURL(ctx, trackID)
	if err != nil {
		return nil, err
	}
	return openURLDownload(ctx, a.Name(), addr)
}

// Jamendo: the track's download, where its artist allows one.
func (j *jamendoProvider) openDownload(ctx context.Context, trackID string) (*http.Response, error) {
	addr, err := j.downloadURL(ctx, trackID)
	if err != nil {
		return nil, err
	}
	return openURLDownload(ctx, j.Name(), addr)
}

// --- the store -------------------------------------------------------------------

// tdEntry is a download as kept.
type tdEntry struct {
	Provider string `json:"provider"`
	TrackID  string `json:"trackId"`
	Title    string `json:"title,omitempty"`
	Artist   string `json:"artist,omitempty"`
	Album    string `json:"album,omitempty"`
	Track    int    `json:"track,omitempty"`
	Disc     int    `json:"disc,omitempty"`
	AddedAt  int64  `json:"addedAt,omitempty"`
	State    string `json:"state"`
	Bytes    int64  `json:"bytes,omitempty"`
	Size     int64  `json:"size,omitempty"`
	Path     string `json:"path,omitempty"`
	Error    string `json:"error,omitempty"`
	DoneAt   int64  `json:"doneAt,omitempty"`
}

// tdView is a download as the routes give it.
type tdView struct {
	ID       string  `json:"id"` // "<provider>:<trackId>"
	Provider string  `json:"provider"`
	TrackID  string  `json:"trackId"`
	Title    string  `json:"title"`
	Artist   string  `json:"artist"`
	Album    string  `json:"album"`
	State    string  `json:"state"`
	Progress float64 `json:"progress"` // 0..1
	Bytes    int64   `json:"bytes"`
	Size     int64   `json:"size"`
	Path     string  `json:"path,omitempty"`
	Error    string  `json:"error,omitempty"`
	DoneAt   int64   `json:"doneAt,omitempty"`
}

type trackStore struct {
	mu       sync.Mutex
	path     string
	items    map[string]*tdEntry // by trackKey
	queue    []string
	active   map[string]*pcJob
	reserved map[string]bool
	closing  bool
	wg       sync.WaitGroup
}

func trackKey(provider, trackID string) string { return provider + ":" + trackID }

func newTrackStore(path string) *trackStore {
	return &trackStore{path: path, items: map[string]*tdEntry{}, active: map[string]*pcJob{}, reserved: map[string]bool{}}
}

// loadTrackStore reads the state file; a missing one is no downloads yet,
// an unreadable one is kept aside as .bad. Downloads that were running are
// queued again, in the order they were asked for.
func loadTrackStore(path string) *trackStore {
	s := newTrackStore(path)
	b, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("downloads: %v", err)
		}
		return s
	}
	var d struct {
		Downloads []*tdEntry `json:"downloads"`
	}
	if err := json.Unmarshal(b, &d); err != nil {
		log.Printf("downloads: %s cannot be read (%v); kept as %s.bad", path, err, path)
		_ = os.Rename(path, path+".bad")
		return s
	}
	for _, e := range d.Downloads {
		if e == nil || e.Provider == "" || e.TrackID == "" || len(e.TrackID) > trackMaxID || strings.Contains(e.Provider, ":") {
			continue
		}
		key := trackKey(e.Provider, e.TrackID)
		if s.items[key] != nil {
			continue
		}
		switch e.State {
		case dlQueued, dlDownloading:
			e.State, e.Bytes, e.Path, e.Error = dlQueued, 0, "", ""
			s.queue = append(s.queue, key)
		case dlDone, dlFailed:
		default:
			continue
		}
		s.items[key] = e
	}
	sort.SliceStable(s.queue, func(i, j int) bool { return s.items[s.queue[i]].AddedAt < s.items[s.queue[j]].AddedAt })
	return s
}

// startTrackDownloads loads the downloads and goes on with those that were
// not finished.
func startTrackDownloads() {
	s := loadTrackStore(trackStatePath)
	tracks = s
	s.mu.Lock()
	s.kickLocked()
	s.mu.Unlock()
}

// close stops the downloads (queued again at the next start) and waits for
// them.
func (s *trackStore) close() {
	s.mu.Lock()
	s.closing = true
	for _, j := range s.active {
		j.cancel()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// saveLocked writes the state: after every change but a download's progress.
func (s *trackStore) saveLocked() {
	list := make([]*tdEntry, 0, len(s.items))
	for _, e := range s.items {
		list = append(list, e)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].AddedAt != list[j].AddedAt {
			return list[i].AddedAt < list[j].AddedAt
		}
		return trackKey(list[i].Provider, list[i].TrackID) < trackKey(list[j].Provider, list[j].TrackID)
	})
	b, err := json.Marshal(map[string]interface{}{"version": 1, "downloads": list})
	if err == nil {
		err = writeFileAtomic(s.path, b)
	}
	if err != nil {
		log.Printf("downloads: the state could not be written: %v", err)
	}
}

func viewTrack(e *tdEntry) tdView {
	v := tdView{ID: trackKey(e.Provider, e.TrackID), Provider: e.Provider, TrackID: e.TrackID, Title: e.Title, Artist: e.Artist,
		Album: e.Album, State: e.State, Bytes: e.Bytes, Size: e.Size, Path: e.Path, Error: e.Error, DoneAt: e.DoneAt}
	switch {
	case e.State == dlDone:
		v.Progress = 1
	case e.Size > 0 && e.Bytes > 0:
		v.Progress = min(1, float64(e.Bytes)/float64(e.Size))
	}
	return v
}

// --- names -----------------------------------------------------------------------

// trackAudioExts are the extensions a download may get.
var trackAudioExts = map[string]bool{
	".mp3": true, ".m4a": true, ".m4b": true, ".aac": true, ".ogg": true, ".oga": true, ".opus": true, ".flac": true,
	".wav": true, ".mka": true, ".wma": true, ".aiff": true, ".aif": true, ".ape": true, ".wv": true, ".mpc": true,
}

// trackMimeExts are the extensions of the types a server says, beside the
// podcasts' (podcastMimeExts).
var trackMimeExts = map[string]string{
	"application/ogg": ".ogg", "audio/x-ogg": ".ogg", "audio/vorbis": ".ogg", "audio/x-vorbis+ogg": ".ogg",
	"audio/x-ms-wma": ".wma", "audio/aiff": ".aiff", "audio/x-aiff": ".aiff", "audio/x-matroska": ".mka",
	"audio/x-ape": ".ape", "audio/x-wavpack": ".wv", "audio/x-musepack": ".mpc",
}

// trackExt is a download's extension: the name the server gives the file,
// else the address's, else its type's, else .mp3.
func trackExt(resp *http.Response) string {
	if _, params, err := mime.ParseMediaType(resp.Header.Get("Content-Disposition")); err == nil {
		if ext := strings.ToLower(path.Ext(params["filename"])); trackAudioExts[ext] {
			return ext
		}
	}
	if resp.Request != nil && resp.Request.URL != nil {
		if ext := strings.ToLower(path.Ext(resp.Request.URL.Path)); trackAudioExts[ext] {
			return ext
		}
	}
	if t, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type")); err == nil {
		if ext, ok := trackMimeExts[t]; ok {
			return ext
		}
		if ext, ok := podcastMimeExts[t]; ok && trackAudioExts[ext] {
			return ext
		}
	}
	return ".mp3"
}

// trackMusicDir is the music folder: trackFilesDir, or the folder of that
// name in other letters there already ("music" for "Music"; on vfat they
// are one folder anyway).
func trackMusicDir() string {
	if _, err := os.Lstat(trackFilesDir); err == nil {
		return trackFilesDir
	}
	parent, name := filepath.Split(trackFilesDir)
	if list, err := os.ReadDir(parent); err == nil {
		for _, d := range list {
			if d.IsDir() && strings.EqualFold(d.Name(), name) {
				return filepath.Join(parent, d.Name())
			}
		}
	}
	return trackFilesDir
}

// trackDest is the folder and the name (without extension) of a download:
// <artist>/<album>/<nn> <title>, the album left out when it has none, the
// disc before the number from the second disc on.
func trackDest(e *tdEntry) (dir, stem string) {
	dir = filepath.Join(trackMusicDir(), podcastFileName(e.Artist, "Unknown Artist", 100))
	if album := podcastFileName(e.Album, "", 100); album != "" {
		dir = filepath.Join(dir, album)
	}
	stem = podcastFileName(e.Title, "Track", podcastMaxName-16)
	if e.Track > 0 && e.Track < 1000 {
		no := fmt.Sprintf("%02d", e.Track)
		if e.Disc > 1 && e.Disc < 100 {
			no = strconv.Itoa(e.Disc) + "-" + no
		}
		stem = no + " " + stem
	}
	return dir, stem
}

// insideTrackDir: p is a regular file (not a link) in the music folder, both
// as written and with any links in the folder's path followed.
func insideTrackDir(p string) bool {
	if p == "" || !filepath.IsAbs(p) {
		return false
	}
	within := func(base, p string) bool {
		rel, err := filepath.Rel(base, p)
		return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
	}
	base := filepath.Clean(trackMusicDir())
	if !within(base, filepath.Clean(p)) {
		return false
	}
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		return false
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil || !within(realBase, real) {
		return false
	}
	fi, err := os.Lstat(p)
	return err == nil && fi.Mode().IsRegular()
}

// removeTrackFile removes a download and the folders it leaves empty (its
// album's, its artist's), never the music folder itself.
func removeTrackFile(p string) {
	if !insideTrackDir(p) {
		if p != "" {
			log.Printf("downloads: %q is not in %s, left alone", p, trackMusicDir())
		}
		return
	}
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		log.Printf("downloads: %v", err)
		return
	}
	base := filepath.Clean(trackMusicDir())
	for dir := filepath.Dir(p); dir != base && strings.HasPrefix(dir, base+string(filepath.Separator)); dir = filepath.Dir(dir) {
		if os.Remove(dir) != nil { // not empty: it stays, and so do those above
			break
		}
	}
}

// uniquePathLocked is a free path in dir for stem+ext ("stem (2).ext" when
// that one is taken), reserved until the download ends.
func (s *trackStore) uniquePathLocked(dir, stem, ext string) string {
	for i := 1; ; i++ {
		name := stem
		if i > 1 {
			name += " (" + strconv.Itoa(i) + ")"
		}
		p := filepath.Join(dir, name+ext)
		if s.reserved[p] {
			continue
		}
		if _, err := os.Lstat(p); err == nil {
			continue
		}
		if _, err := os.Lstat(p + ".part"); err == nil {
			continue
		}
		s.reserved[p] = true
		return p
	}
}

// checkTrackSpace makes the music folder and checks it has room for size
// bytes and podcastSpaceMargin.
func checkTrackSpace(size int64) error {
	dir := trackMusicDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return errors.New("the music folder cannot be made")
	}
	free, err := podcastFreeSpace(dir)
	if err != nil {
		return errors.New("the free space cannot be told")
	}
	if free < uint64(max(size, 0))+podcastSpaceMargin {
		return errors.New("there is not enough free space for this track")
	}
	return nil
}

// --- the queue -------------------------------------------------------------------

// kickLocked starts queued downloads while fewer than trackMaxActive run.
func (s *trackStore) kickLocked() {
	for !s.closing && len(s.active) < trackMaxActive && len(s.queue) > 0 {
		key := s.queue[0]
		s.queue = s.queue[1:]
		e := s.items[key]
		if e == nil || e.State != dlQueued {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		job := &pcJob{cancel: cancel}
		s.active[key] = job
		e.State, e.Bytes, e.Size = dlDownloading, 0, 0
		entry := *e
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer cancel()
			s.run(ctx, job, key, &entry)
		}()
	}
}

// stopLocked ends a download, queued or running (its part file goes).
func (s *trackStore) stopLocked(key string, e *tdEntry) {
	switch e.State {
	case dlQueued:
		for i, q := range s.queue {
			if q == key {
				s.queue = append(s.queue[:i:i], s.queue[i+1:]...)
				break
			}
		}
	case dlDownloading:
		if j := s.active[key]; j != nil {
			j.cancel()
			delete(s.active, key)
		}
	}
}

// run downloads one track and records how it went, unless it was stopped
// meanwhile.
func (s *trackStore) run(ctx context.Context, job *pcJob, key string, e *tdEntry) {
	final, n, err := s.fetch(ctx, job, key, e)
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.reserved, job.path)
	current := s.active[key] == job
	if current {
		delete(s.active, key)
	}
	cur := s.items[key]
	switch {
	case !current || cur == nil:
		// Stopped or deleted meanwhile: what it made goes.
		if err == nil {
			removeTrackFile(final)
		}
	case s.closing && ctx.Err() != nil:
		cur.State, cur.Bytes = dlQueued, 0 // again at the next start
	case err != nil:
		log.Printf("downloads: %s %s: %v", e.Provider, e.TrackID, err)
		cur.State, cur.Bytes, cur.Error = dlFailed, 0, err.Error()
	default:
		cur.State, cur.Bytes, cur.Size, cur.Path, cur.Error, cur.DoneAt = dlDone, n, n, final, "", podcastNow().UnixMilli()
	}
	s.saveLocked()
	s.kickLocked()
}

func (s *trackStore) progress(key string, job *pcJob, bytes, size int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[key] != job {
		return
	}
	if e := s.items[key]; e != nil {
		e.Bytes = bytes
		if size > 0 {
			e.Size = size
		}
	}
}

// fetch writes the track to a new file in its album's folder; it gives the
// file and its size.
func (s *trackStore) fetch(ctx context.Context, job *pcJob, key string, e *tdEntry) (string, int64, error) {
	lookup := func() MusicProvider {
		providersMu.RLock()
		defer providersMu.RUnlock()
		return providers[e.Provider]
	}
	p := lookup()
	if p == nil {
		// A download going on from before a restart can be here before the
		// Videos accounts' servers have been read.
		trackRefreshAccounts()
		p = lookup()
	}
	dl, ok := p.(trackDownloader)
	if !ok {
		return "", 0, errors.New("the account this track is from is no longer there")
	}
	if err := checkTrackSpace(0); err != nil {
		return "", 0, err
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var stalled atomic.Bool
	watchdog := time.AfterFunc(podcastStall, func() { stalled.Store(true); cancel() })
	defer watchdog.Stop()
	fail := func(err error) error {
		switch {
		case stalled.Load():
			return errors.New("the download stalled")
		case ctx.Err() != nil:
			return errors.New("the download was stopped")
		}
		return err
	}

	resp, err := dl.openDownload(ctx, e.TrackID)
	if err != nil {
		return "", 0, fail(err)
	}
	defer resp.Body.Close()
	size := max(resp.ContentLength, 0)
	if err := checkTrackSpace(size); err != nil {
		return "", 0, err
	}
	dir, stem := trackDest(e)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", 0, errors.New("the album's folder cannot be made")
	}
	s.mu.Lock()
	final := s.uniquePathLocked(dir, stem, trackExt(resp))
	job.path = final
	s.mu.Unlock()
	s.progress(key, job, 0, size)

	part := final + ".part"
	// What is left of a download that ends early goes with the folders it
	// emptied (removeTrackFile) - which may be this one's, of another that
	// just ended: made again then.
	out, err := os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if os.IsNotExist(err) && os.MkdirAll(dir, 0o755) == nil {
		out, err = os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	}
	if err != nil {
		return "", 0, errors.New("the file cannot be written")
	}
	var n, reported int64
	lastReport := time.Now()
	buf := make([]byte, 64<<10)
	for {
		k, rerr := resp.Body.Read(buf)
		if k > 0 {
			watchdog.Reset(podcastStall)
			if _, werr := out.Write(buf[:k]); werr != nil {
				out.Close()
				removeTrackFile(part)
				return "", 0, fail(errors.New("the file cannot be written (is the storage full?)"))
			}
			n += int64(k)
			// The first bytes at once, then every 256 KiB or half second.
			if reported == 0 || n-reported >= 256<<10 || time.Since(lastReport) > 500*time.Millisecond {
				s.progress(key, job, n, size)
				reported, lastReport = n, time.Now()
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			out.Close()
			removeTrackFile(part)
			return "", 0, fail(errors.New("the download broke off"))
		}
	}
	if err := out.Close(); err != nil {
		removeTrackFile(part)
		return "", 0, errors.New("the file cannot be written")
	}
	if (size > 0 && n != size) || n == 0 {
		removeTrackFile(part)
		return "", 0, errors.New("the download broke off")
	}
	if ctx.Err() != nil {
		removeTrackFile(part)
		return "", 0, fail(ctx.Err())
	}
	if err := os.Rename(part, final); err != nil {
		removeTrackFile(part)
		return "", 0, errors.New("the file cannot be written")
	}
	return final, n, nil
}

// fileURL is the file:// address of a track's download while the file is
// there, else "".
func (s *trackStore) fileURL(provider, trackID string) string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	e := s.items[trackKey(provider, trackID)]
	file := ""
	if e != nil && e.State == dlDone {
		file = e.Path
	}
	s.mu.Unlock()
	if file == "" || !insideTrackDir(file) {
		return ""
	}
	return (&url.URL{Scheme: "file", Path: file}).String()
}

// --- the routes ------------------------------------------------------------------

func registerTrackRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/downloads", withCORS(handleTrackDownloads))
	mux.HandleFunc("/downloads/cancel", withCORS(handleTrackDownloadCancel))
	mux.HandleFunc("/downloads/delete", withCORS(handleTrackDownloadDelete))
}

func trackRoute(w http.ResponseWriter, r *http.Request, method string) *trackStore {
	if r.Method != method {
		w.Header().Set("Allow", method)
		httpErr(w, http.StatusMethodNotAllowed, "use "+method)
		return nil
	}
	if tracks == nil {
		httpErr(w, http.StatusServiceUnavailable, "downloads are not ready yet")
		return nil
	}
	return tracks
}

// trackText is a name from a request: one line, of a length.
func trackText(s string) string {
	s = oneLine(s)
	if len(s) > trackMaxText {
		s = strings.ToValidUTF8(s[:trackMaxText], "")
	}
	return s
}

// POST /provider/<id>/download {trackId, title, artist, album, track, disc}
// -> {download}, queued. The names are what the file is called by; the
// track's own tags are the file's. 409 for a provider whose tracks are not
// to be kept, 507 with too little room.
func handleTrackDownload(w http.ResponseWriter, r *http.Request, p MusicProvider) {
	s := trackRoute(w, r, http.MethodPost)
	if s == nil {
		return
	}
	if _, ok := p.(trackDownloader); !ok {
		httpErr(w, http.StatusConflict, p.Name()+" does not let its music be downloaded")
		return
	}
	var body struct {
		TrackID string `json:"trackId"`
		Title   string `json:"title"`
		Artist  string `json:"artist"`
		Album   string `json:"album"`
		Track   int    `json:"track"`
		Disc    int    `json:"disc"`
	}
	if !podcastBody(w, r, podcastBodyLimit, &body) {
		return
	}
	if body.TrackID == "" || len(body.TrackID) > trackMaxID {
		httpErr(w, http.StatusBadRequest, "trackId is required")
		return
	}
	key := trackKey(p.ID(), body.TrackID)
	s.mu.Lock()
	e := s.items[key]
	if e != nil && (e.State == dlQueued || e.State == dlDownloading || (e.State == dlDone && insideTrackDir(e.Path))) {
		v := viewTrack(e)
		s.mu.Unlock()
		writeJSON(w, map[string]interface{}{"download": v})
		return
	}
	full := e == nil && len(s.items) >= trackMaxKept
	s.mu.Unlock()
	if full {
		httpErr(w, http.StatusInsufficientStorage, "there are too many downloads: remove some first")
		return
	}
	if err := checkTrackSpace(0); err != nil {
		httpErr(w, http.StatusInsufficientStorage, err.Error())
		return
	}
	s.mu.Lock()
	e = s.items[key]
	if e == nil || (e.State != dlQueued && e.State != dlDownloading) {
		e = &tdEntry{Provider: p.ID(), TrackID: body.TrackID, Title: trackText(body.Title), Artist: trackText(body.Artist),
			Album: trackText(body.Album), Track: max(body.Track, 0), Disc: max(body.Disc, 0), AddedAt: podcastNow().UnixMilli(),
			State: dlQueued}
		s.items[key] = e
		s.queue = append(s.queue, key)
		s.saveLocked()
		s.kickLocked()
	}
	v := viewTrack(e)
	s.mu.Unlock()
	writeJSON(w, map[string]interface{}{"download": v})
}

// GET /downloads -> {downloads, downloading}: those running first, then the
// queued, the failed, and the done ones, the last finished first. A done
// one whose file is gone (removed over USB, or in the app's library) is
// forgotten.
func handleTrackDownloads(w http.ResponseWriter, r *http.Request) {
	s := trackRoute(w, r, http.MethodGet)
	if s == nil {
		return
	}
	s.mu.Lock()
	done := map[string]string{}
	for key, e := range s.items {
		if e.State == dlDone {
			done[key] = e.Path
		}
	}
	s.mu.Unlock()
	gone := []string{}
	for key, p := range done {
		if !insideTrackDir(p) {
			gone = append(gone, key)
		}
	}
	s.mu.Lock()
	for _, key := range gone {
		if e := s.items[key]; e != nil && e.State == dlDone && e.Path == done[key] {
			delete(s.items, key)
		}
	}
	if len(gone) > 0 {
		s.saveLocked()
	}
	out := make([]tdView, 0, len(s.items))
	for _, e := range s.items {
		out = append(out, viewTrack(e))
	}
	added := map[string]int64{}
	for key, e := range s.items {
		added[key] = e.AddedAt
	}
	downloading := len(s.active) + len(s.queue)
	s.mu.Unlock()
	rank := map[string]int{dlDownloading: 0, dlQueued: 1, dlFailed: 2, dlDone: 3}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if rank[a.State] != rank[b.State] {
			return rank[a.State] < rank[b.State]
		}
		if a.State == dlDone && a.DoneAt != b.DoneAt {
			return a.DoneAt > b.DoneAt
		}
		if added[a.ID] != added[b.ID] {
			return added[a.ID] < added[b.ID]
		}
		return a.ID < b.ID
	})
	writeJSON(w, map[string]interface{}{"downloads": out, "downloading": downloading})
}

// trackIDRoute reads {id: "<provider>:<trackId>"} and gives the store and
// the id, or nil when it answered already.
func trackIDRoute(w http.ResponseWriter, r *http.Request) (*trackStore, string) {
	s := trackRoute(w, r, http.MethodPost)
	if s == nil {
		return nil, ""
	}
	var body struct {
		ID string `json:"id"`
	}
	if !podcastBody(w, r, podcastBodyLimit, &body) {
		return nil, ""
	}
	s.mu.Lock()
	known := s.items[body.ID] != nil
	s.mu.Unlock()
	if !known {
		httpErr(w, http.StatusNotFound, "no such download")
		return nil, ""
	}
	return s, body.ID
}

// POST /downloads/cancel {id} -> {ok}: a queued or running download stops
// and is forgotten, a failed one is forgotten; a done one stays.
func handleTrackDownloadCancel(w http.ResponseWriter, r *http.Request) {
	s, key := trackIDRoute(w, r)
	if s == nil {
		return
	}
	s.mu.Lock()
	if e := s.items[key]; e != nil && e.State != dlDone {
		s.stopLocked(key, e)
		delete(s.items, key)
		s.saveLocked()
		s.kickLocked()
	}
	s.mu.Unlock()
	writeJSON(w, map[string]bool{"ok": true})
}

// POST /downloads/delete {id} -> {ok}: the download stops, its file is
// removed, and it is forgotten.
func handleTrackDownloadDelete(w http.ResponseWriter, r *http.Request) {
	s, key := trackIDRoute(w, r)
	if s == nil {
		return
	}
	file := ""
	s.mu.Lock()
	if e := s.items[key]; e != nil {
		if e.State == dlDone {
			file = e.Path
		}
		s.stopLocked(key, e)
		delete(s.items, key)
		s.saveLocked()
		s.kickLocked()
	}
	s.mu.Unlock()
	removeTrackFile(file)
	writeJSON(w, map[string]bool{"ok": true})
}
