package main

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// MusicProvider is the connector contract (see docs/MUSIC-CONNECTORS.md). Each
// music service implements it. Spotify is the special case (playback via
// librespot/Connect, no stream URL); "stream-URL" providers (SoundCloud,
// YouTube, Deezer, …) return a direct URL that the shared gst player plays.
type MusicProvider interface {
	ID() string   // short id, e.g. "spotify", "youtube", "soundcloud"
	Name() string // display name
	Search(ctx context.Context, query string, limit int) ([]providerTrack, error)
	// StreamURL resolves a playable http(s) audio URL for a track id, or "" if
	// this provider plays via its own mechanism (Spotify → Connect/librespot).
	StreamURL(ctx context.Context, trackID string) (string, error)
}

// formatSelector is an OPTIONAL provider capability: resolve a stream URL preferring a
// specific format label (e.g. "OPUS 160") for the format selector. YouTube and
// SoundCloud implement it and say what they picked with reportFormats; resolveStream
// falls back to plain StreamURL for everyone else.
type formatSelector interface {
	StreamURLFormat(ctx context.Context, trackID, format string) (string, error)
}

// videoResolver is an OPTIONAL provider capability: resolve a playable VIDEO (as
// opposed to StreamURL's audio-only url) for a track id, no taller than maxHeight
// (0: the provider's default). Only YouTube implements it (a progressive file, else
// HLS -- see youtube.go). Unlike /provider/<id>/play, the "resolveVideo" action does NOT
// hand the url to the internal headless audio pipeline -- it hands it back to the
// caller, which plays it in the native hardware-decoding Videos app instead.
type videoResolver interface {
	StreamVideo(ctx context.Context, trackID string, maxHeight int) (videoStream, error)
}

// filteredSearcher is an OPTIONAL provider capability: search with one of the
// provider's own filters (GET /provider/<id>/search?q=&filter=). YouTube's: "live",
// streams that are on now.
type filteredSearcher interface {
	SearchFiltered(ctx context.Context, query, filter string, limit int) ([]providerTrack, error)
}

// videoStream is what resolveVideo answers: the url and how to play it.
type videoStream struct {
	URL      string `json:"url"`
	Protocol string `json:"protocol"`          // "progressive" (one file) or "hls"
	Height   int    `json:"height,omitempty"`  // of the picture, where known
	Heights  []int  `json:"heights,omitempty"` // it can be resolved at (as maxHeight), tallest first
	Live     bool   `json:"live,omitempty"`    // a live stream (HLS only)
}

// current stream context so /stream/switchformat can re-resolve the playing track in a
// different format without the UI having to re-send the track id.
var (
	curMu       sync.Mutex
	curProvider MusicProvider
	curTrackID  string
)

func setStreamContext(p MusicProvider, trackID string) {
	curMu.Lock()
	curProvider, curTrackID = p, trackID
	curMu.Unlock()
}

func streamContext() (MusicProvider, string) {
	curMu.Lock()
	defer curMu.Unlock()
	return curProvider, curTrackID
}

func resolveStream(ctx context.Context, p MusicProvider, trackID, format string) (string, error) {
	if format != "" {
		if fs, ok := p.(formatSelector); ok {
			return fs.StreamURLFormat(ctx, trackID, format)
		}
	}
	return p.StreamURL(ctx, trackID)
}

// providerTrack is the normalised track shape returned to the app.
type providerTrack struct {
	ID         string `json:"id"`
	Provider   string `json:"provider"`
	Title      string `json:"title"`
	Artist     string `json:"artist"`
	Album      string `json:"album"`
	Thumbnail  string `json:"thumbnail"`
	DurationMs int    `json:"duration_ms"`
	// Published is a relative-time label ("2 weeks ago") for providers that have one
	// (currently just YouTube search results, straight from InnerTube's publishedTimeText).
	Published string `json:"published,omitempty"`
	// Track and Disc: its place on its album, from providers that say (Subsonic).
	Track int `json:"track,omitempty"`
	Disc  int `json:"disc,omitempty"`
	// Path the app should hand to playback. For Spotify: spotify:track:<id>.
	// For stream-URL providers: provider:<id>:<trackid> (the app calls
	// /provider/<id>/play to actually start it).
	Path string `json:"path"`
}

// providersMu guards `providers` (and the first-party `downloaders`/`dzDL` state in
// providerauth.go), which are mutated at runtime when a music account is added via
// the Accounts flow. Reads on the hot search/play path take RLock.
var (
	providers   = map[string]MusicProvider{}
	providersMu sync.RWMutex
)

func registerProvider(p MusicProvider) {
	providersMu.Lock()
	providers[p.ID()] = p
	providersMu.Unlock()
}

// providerReady reports whether a provider is usable right now, so /providers can hide
// account-required connectors until their account is added. Credential providers
// (Qobuz/Tidal) are only in the registry once configured, so they're inherently gated;
// Spotify is always registered but is useless without a login session.
func providerReady(id string) bool {
	if id == "youtube" {
		// Playback works self-contained: the VISIONOS InnerTube client (ANDROID_VR
		// until 2026-08) returns direct, un-ciphered audio URLs, and an anonymous
		// visitor session (visitorData + visitor cookies) clears the bot-check -- no
		// OAuth, no PoToken, no signature descrambling. Always available.
		return true
	}
	if id == "spotify" {
		sess.mu.RLock()
		ready := sess.client != nil
		sess.mu.RUnlock()
		return ready
	}
	return true
}

// GET /providers -> {providers: [{id, name, browse?, download?}]}
func handleProviders(w http.ResponseWriter, r *http.Request) {
	type row struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		// Browse: the provider has a library to walk, artists to albums to
		// tracks (libraryBrowser, browse.go). Left out when it has none.
		Browse bool `json:"browse,omitempty"`
		// Download: its tracks may be kept on the device (trackDownloader,
		// trackdownload.go). Left out when they may not.
		Download bool `json:"download,omitempty"`
	}
	// The servers of the user's Videos accounts, looked at again now and then.
	refreshMediaAccounts(false)
	out := []row{}
	providersMu.RLock()
	for _, p := range providers {
		if !providerReady(p.ID()) {
			continue
		}
		_, browse := p.(libraryBrowser)
		_, download := p.(trackDownloader)
		out = append(out, row{ID: p.ID(), Name: p.Name(), Browse: browse, Download: download})
	}
	providersMu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	writeJSON(w, map[string]interface{}{"providers": out})
}

// GET /provider/<id>/search?q=&limit=
// POST /provider/<id>/play  {trackId}
// POST /provider/<id>/resolve  {trackId, format?} -> {url, format?, formats?}
// POST /provider/<id>/download {trackId, title, artist, album, track, disc} -> {download}
func handleProviderRoute(w http.ResponseWriter, r *http.Request) {
	// path: /provider/<id>/<action>
	rest := strings.TrimPrefix(r.URL.Path, "/provider/")
	parts := strings.SplitN(rest, "/", 2)
	if len(parts) < 2 {
		httpErr(w, http.StatusBadRequest, "usage: /provider/<id>/<search|play>")
		return
	}
	id, action := parts[0], parts[1]
	providersMu.RLock()
	p := providers[id]
	providersMu.RUnlock()
	if p == nil {
		httpErr(w, http.StatusNotFound, "unknown provider: "+id)
		return
	}
	switch action {
	case "search":
		q := r.URL.Query().Get("q")
		limit := 50
		if l, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && l > 0 {
			limit = l
		}
		var tracks []providerTrack
		var err error
		if filter := r.URL.Query().Get("filter"); filter != "" {
			fs, ok := p.(filteredSearcher)
			if !ok {
				httpErr(w, http.StatusBadRequest, id+" cannot filter its search")
				return
			}
			tracks, err = fs.SearchFiltered(r.Context(), q, filter, limit)
		} else {
			tracks, err = p.Search(r.Context(), q, limit)
		}
		if err != nil {
			httpErr(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, map[string]interface{}{"tracks": tracks})
	case "play":
		var body struct {
			TrackID string `json:"trackId"`
			Format  string `json:"format"` // optional preferred format label (selector)
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		url, err := resolveStream(r.Context(), p, body.TrackID, body.Format)
		if err != nil {
			httpErr(w, http.StatusBadGateway, err.Error())
			return
		}
		if url == "" {
			httpErr(w, http.StatusConflict, id+" has no stream URL (plays via its own engine)")
			return
		}
		setStreamContext(p, body.TrackID) // remember for /stream/switchformat
		if err := playStreamURL(url); err != nil {
			httpErr(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	case "resolve":
		// The URL /play would hand to the daemon's own pipeline, for a client
		// that plays the stream itself (the QML player, through Qt
		// Multimedia): direct for most providers, this daemon's /dzstream,
		// /tidalstream or /applestream proxy for Deezer, Tidal and Apple.
		// Spotify has none: it plays through librespot (/player/*).
		var body struct {
			TrackID string `json:"trackId"`
			Format  string `json:"format"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.TrackID == "" {
			httpErr(w, http.StatusBadRequest, "trackId is required")
			return
		}
		// A track that was downloaded plays from its file, with no network.
		if file := tracks.fileURL(id, body.TrackID); file != "" {
			writeJSON(w, map[string]interface{}{"url": file, "downloaded": true})
			return
		}
		// With the URL go the format resolved and the others the track has, from a
		// provider that has a choice (formatSelector); the client passes one of
		// them back as format to switch.
		ctx, formats := withFormatReport(r.Context())
		url, err := resolveStream(ctx, p, body.TrackID, body.Format)
		if err != nil {
			httpErr(w, http.StatusBadGateway, err.Error())
			return
		}
		if url == "" {
			httpErr(w, http.StatusConflict, id+" has no stream URL (plays via its own engine)")
			return
		}
		// preview: the URL plays only a preview of the track, and why.
		writeJSON(w, struct {
			URL     string   `json:"url"`
			Format  string   `json:"format,omitempty"`
			Formats []string `json:"formats,omitempty"`
			Preview string   `json:"preview,omitempty"`
		}{url, formats.format, formats.formats, formats.preview})
	case "download":
		handleTrackDownload(w, r, p)
	case "artists", "artist", "album", "albums":
		handleBrowseRoute(w, r, p, action)
	case "playlists", "playlist":
		handlePlaylistRoute(w, r, p, action)
	case "resolveVideo":
		// {trackId, maxHeight?} -> {url, protocol, height?, heights?, live?}
		var body struct {
			TrackID   string `json:"trackId"`
			MaxHeight int    `json:"maxHeight"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		vr, ok := p.(videoResolver)
		if !ok {
			httpErr(w, http.StatusConflict, id+" has no video stream")
			return
		}
		v, err := vr.StreamVideo(r.Context(), body.TrackID, body.MaxHeight)
		if err != nil {
			httpErr(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, v)
	default:
		httpErr(w, http.StatusBadRequest, "unknown action: "+action)
	}
}
