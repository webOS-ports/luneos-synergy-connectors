# LuneOS Synergy connectors

Account connectors for LuneOS: each one is an account type in Settings → Accounts
and plugs a network or service into the stock apps.

| Family | Connectors | What they feed |
|---|---|---|
| `cloud/` | box, dropbox, flickr, google (Drive), hidrive, kdrive, koofr, mega, onedrive, pcloud, immich, photoprism, pigallery2, s3, smugmug, webdav (Nextcloud, ownCloud, any WebDAV server), yandex | Documents (DOCUMENTS) and Photos (PHOTO.UPLOAD) |
| `im/` | discord, facebook (E2EE), googlechat, irc, matrix, signal, teams, telegram, whatsapp | Messaging, through `imlibpurpleservice` and libpurple |
| `music/` | apple, archive, deezer, jamendo, qobuz, soundcloud, spotify, tidal, youtube | Music, through the streaming daemon |
| `video/` | archive (the Internet Archive's films, TV and cartoons), emby, jellyfin, m3u (IPTV and other playlists of web streams), mediathek (ARD, ZDF, Arte, 3sat and the other public broadcasters of Germany, Austria and Switzerland), owncast (self-hosted live streams), peertube, plex, upnp (UPnP/DLNA media servers: MiniDLNA, NAS, Kodi, or Plex and Jellyfin's DLNA); youtube (opt-in, not in the default image) | Videos (Video, subtype STREAMING), through org.webosports.service.videos |

## Layout

Every connector has its own folder; what the family shares lives in `_core/`.

```
cloud/_core/service/_cloudcore     shared runtime of every connector: node/ (bus, http, OAuth2/PKCE,
                                   credentials, the common commands), on LuneOS's node 22
cloud/_core/apps/                  com.palm.app.cloud-auth, the shared OAuth sign-in app
cloud/<name>/account/              account template + icons  -> /usr/palm/public/accounts/
cloud/<name>/service/              the connector's service -> /usr/palm/services/
cloud/<name>/apps/                 its own sign-in app, where it has one (kdrive, mega, s3, webdav, flickr, smugmug, immich, photoprism,
                                   pigallery2)
cloud/<name>/files/sysbus/         its service's LS2 files (webos_system_bus) -> /usr/share/luna-service2/

im/<name>/account/                 account template + icons
im/<name>/apps/                    sign-in (validator) app
im/<name>/calling/media/           call media engine, where the connector has its own (signal, teams)
im/<name>/files/sysbus/            LS2 files for its call service (webos_system_bus), where it has one
im/telegram/plugin/tgcalls-lite/   the Telegram call engine, a static library tdlib-purple links

music/_core/service/               spotify-webos-service, the Go streaming daemon (127.0.0.1:8730)
music/_core/apps/                  org.webosports.app.musicauth, the shared sign-in app
music/<name>/account/              account template + icons

video/_core/service/               org.webosports.service.videos: one node service for every video
                                   connector (bus methods, contract, SSDP, a small XML reader), on
                                   _cloudcore/node -> /usr/palm/services/
video/_core/apps/                  org.webosports.app.videoauth, the shared sign-in app
video/_core/files/sysbus/          the service's LS2 files
video/<name>/account/              account template + icons
video/<name>/provider/             the connector, a module of the service -> providers/<name>.js

tests/                             on-device test harness (see tests/README.md)
```

The libpurple protocol plug-ins themselves are not here: the recipes in meta-webos-ports
(`recipes-support/pidgin/`) fetch each one from its upstream and carry the LuneOS changes as
patches. `purple-combined` is one library that registers the WhatsApp, Facebook E2EE and Matrix
protocols.

## Building

The connectors are built and packaged by the recipes in
[meta-webos-ports](https://github.com/webOS-ports/meta-webos-ports)
(`meta-luneos/recipes-luneos/synergy/` and `recipes-support/pidgin/`).

## Video

Videos (org.webosports.app.videoplayer) lists every account with the capability
`Video` as a library beside the device's own videos, and browses it through
`luna://org.webosports.service.videos/`:

| Method | Takes | Answers |
|---|---|---|
| `listSources` | – | `sources`: one per account; one per media server found for UPnP, and one per server a plex.tv account reaches (`sourceId` = account id, or `<account id>\|<UDN or Plex server id>`) |
| `listSections` | `sourceId` | `sections`: `{id, title, layout: row\|grid}` |
| `listItems` | `sourceId`, `sectionId` or `parentId`, `cursor`, `limit` | `items`, `nextCursor` |
| `getItem` | `sourceId`, `itemId` | `item`, with `seasons` (a show) or `children` (a season, a folder) |
| `search` | `sourceId`, `query`, `cursor`, `limit` | `items`, `nextCursor` |
| `searchAll` | `query`, `limit` (per source, 10), `sourceIds` (else every source) | `results`: `{sourceId, items, nextCursor}` for each source that can search and found something, in source order; `failed`: `{sourceId, errorCode, errorText}` |
| `continueWatching` | `limit` (20), `sourceIds` (else every source) | `items`: what was being watched on the sources that keep a place, each with its `sourceId`, the last watched (`lastPlayedAt`) first; `failed` as above |
| `resolve` | `sourceId`, `itemId`, `prefer {maxHeight, codecs, audioCodecs}` | `stream {url, protocol, subtitles, startMs, session, drm: null}` |
| `resolveDownload` | `sourceId`, `itemId`, `prefer` as `resolve` | `download {url, ext, mime, subtitles}`: the video as one file, for Videos to keep on the device |
| `reportProgress` | `sourceId`, `itemId`, `positionMs`, `durationMs`, `state`, `session` | – (Emby, Jellyfin and Plex keep their place) |
| `login` | `templateId` and what the sign-in app asked for | the account (the validator) |
| `searchPeerTubeInstances` | `query` | healthy, non-NSFW instances from instances.joinpeertube.org |
| `plexPin` | – | `pinId`, `code`, `clientId`, `expiresIn`, `linkUrl`: a code to enter at plex.tv/link; `login` with `pinId` and `clientId` then signs in |
| `m3uCatalogs` | – | `catalogs`: `{id, name, region, topic}`, Free-TV/IPTV's lists for the M3U sign-in; `login` with `catalog` (an `id`) adds one; `source {name, link}` |

Only Videos may browse (`allow`); `login`, `plexPin`, `m3uCatalogs` and the instance list are open, as for the
other sign-in apps. Every reply is cut to the shapes in `contract.js`; links are
http(s) only, and a stream's link can carry the server's token (Jellyfin's
`ApiKey`, Emby's `api_key`, Plex's `X-Plex-Token`, an IPTV list's user name and password) - the service never logs links or credentials. Errors: `AUTH_EXPIRED`,
`NOT_FOUND`, `SERVER_UNREACHABLE`, `SERVER_ERROR`, `NO_SOURCE`, `DRM_REQUIRED`,
`GEO_BLOCKED`, besides _cloudcore's.

A source whose `features.download` is true has videos that can be kept on the device:
`resolveDownload` gives the link of one file and the extension to save it with (one of the
containers Videos lists), and Videos hands the link to the download manager
(`com.webos.service.downloadmanager`), so the service transfers nothing itself. Jellyfin, Emby and
Plex give the file as the server has it (Jellyfin's and Emby's static link, Plex's part), with no
playback asked for or started; the Internet Archive, PeerTube, the Mediatheks and UPnP servers
give what `resolve` plays when that is one file. A video that only comes cut in pieces (HLS, DASH)
or live is `NOT_SUPPORTED`, and so is every video of the sources that are only streams (M3U
playlists, Owncast, YouTube).

`searchAll` and `continueWatching` ask the sources at once, each within 8 seconds; one that fails
or is slow is answered in `failed`, and the others still come.

An M3U account is one playlist at an http(s) address, kept as the account's credential since
IPTV services put the user name and password in it; the account is named by the host and file
name only. Its groups (`group-title`, `#EXTGRP`) are the sections, an entry with no length is a
live channel, and only http(s) entries are kept. `#EXTVLCOPT` and `#KODIPROP` lines (headers, DRM
keys) are not followed, nor YouTube page links. A group of several categories (`A;B`, as iptv-org
writes them) puts the entry in each. The list is read again after 15 minutes.

The sign-in offers Free TV ready made: the per-country and per-topic playlists of
[Free-TV/IPTV](https://github.com/Free-TV/IPTV), which only takes channels that are free to
everybody in their country, or all of them in one list. It picks the phone's region to begin
with; "My own playlist" takes an address instead. The lists are named in the provider, so login
only ever fetches one of those addresses for a `catalog`.

A Mediathek account needs no sign-in: it reads the public broadcasters' libraries through
[MediathekViewWeb](https://mediathekviewweb.de) (`POST /api/query`, `/api/entries`), the search
over the [MediathekView](https://github.com/mediathekview) project's film list, which holds ARD
and its regional channels, ZDF, Arte, 3sat, KiKA, Phoenix, ORF, SRF and more as plain MP4 files
and HLS streams (no DRM). The sections are "New", "Live TV" and one per channel; search goes over
titles and topics. `resolve` picks the tallest of the three links (low, normal, HD) no taller
than `prefer.maxHeight`, by the size the link names where it names one; ARD's subtitles come as
WebVTT. The film list does not say where an item plays, so the CDNs' marks in the links (`/de/`,
`/dach/`, `geo`, ORF's `cms-austria`, ...) are read and such items say "Only in its own country".
Requests name the client (`User-Agent: LuneOS-Videos/1.0`), and answers are kept a minute.

An Internet Archive account has nothing to sign in to. Its sections are archive.org
collections (Feature Films, Classic TV, Animation & Cartoons, Silent Films, Sci-Fi / Horror, Film
Noir, Comedy Films, Short Films, Prelinger Archives, News & Public Affairs), most downloaded first,
through `advancedsearch.php`; search looks in the titles, creators and subjects of every
moving-image item. Items that archive.org only lends or keeps back (`access-restricted-item`, the
lending collections, `stream_only`) and items with no MP4 are left out. An item with a runtime is
one video; one without (a series, a box of cartoons) opens as a folder of its videos, read from
`/metadata/<identifier>`. A video plays from `/download/<identifier>/<file>`: the tallest MP4 no
taller than asked, with the item's `.srt`/`.vtt` files (the speech-recognised `.asr.srt` as
"Automatic captions"). Requests say `User-Agent: LuneOS-Videos/1.0`, and an item's metadata is
kept 10 minutes.

An Owncast account is one server, or the Owncast Directory (directory.owncast.online). A
server is checked with `/api/config` and `/api/status` (a bare host is tried on https, http, then
http on 8080); its one section holds the stream while it is live ("Live Now"), and is an empty
"Not Live Right Now" while it is not. The directory's live servers, NSFW ones left out, are
"Live Now", then its categories that have something live, then "All Live Streams", and can be
searched. Every stream is `live`, and plays from `<server>/hls/stream.m3u8` once the server's
`/api/status` says it is on; from the directory, only a server it lists as live is played. The
directory is read at most every two minutes, a server's status every 20 seconds, as
`LuneOS-Videos/1.0`. Owncast calls these APIs internal, so every field is taken as optional.

YouTube is opt-in. It uses YouTube's unofficial interface (InnerTube), as NewPipe and yt-dlp do:
that is against YouTube's terms of service, and it may stop working whenever YouTube changes it.
The sign-in card says so; there is nothing to sign in to, nothing is downloaded and no API key is
used. The provider does not talk to YouTube itself: it asks the Music service
(spotify-webos-service, 127.0.0.1:8730), which already does for Music. Search is
`/provider/youtube/search`; the sections "Live News" and "Live Music" are the same search with
`filter=live` (streams on now); a result with no length is a live stream. Play is
`/provider/youtube/resolveVideo` with `maxHeight` (at most 720): a progressive H.264 file when
YouTube offers one that plays, otherwise its HLS, served by the Music service as
`http://127.0.0.1:8730/ythls?id=<video>&h=<height>` cut down to the H.264 variants (video-only
MPEG-TS with separate AAC renditions; VP9, taller variants and captions left out). Without the
Music service the account cannot be added and play says it is needed.

It is not in the default image: `youtube` is in config.js `OPTIONAL_PROVIDERS`, which the
service loads only when installed and otherwise leaves out, so it goes in a package of its own
(for example `synergy-video-youtube`, RDEPENDS on the video service and on luneos-synergy-music),
kept out of the packagegroups, that installs:

| From | To |
|---|---|
| `video/youtube/provider/index.js` | `/usr/palm/services/org.webosports.service.videos/providers/youtube.js` |
| `video/youtube/account/org.webosports.video.youtube/` | `/usr/palm/public/accounts/org.webosports.video.youtube/` |

The sign-in card's text and `images/connectors/youtube.png` are in the shared
org.webosports.app.videoauth. Add the package to an image (or `opkg install` it) to have YouTube
in Settings → Accounts; the Accounts service and the video service have to be restarted to see
it, as for any template.

UPnP searches with SSDP from UDP port 41900 and keeps only servers on private,
link-local or loopback addresses. The replies come from each server's own
address, which conntrack does not match to a multicast send, so the device's
firewall must let UDP to port 41900 in from the local network.

## Testing

`node --test tests/unit/*.test.js` runs the unit tests of the node code (the video
service's in `tests/unit/videos.test.js`). `tests/run.py` drives a LuneOS device over adb and checks every connector, from
"installed and registered" through live sign-in, messaging, file round-trips and
playback. See `tests/README.md`.

## Origin and licence

Imported from [webos-synergy-revival](https://github.com/Herrie82/webos-synergy-revival)
(`7db2aa6`) and [org.webosports.app.music](https://github.com/Herrie82/org.webosports.app.music)
(`06fcbde`), keeping what LuneOS uses; the HP TouchPad packaging, installers and
webOS 3.0.5 app patches stayed behind.

This repository is GPL-3.0-or-later (`LICENSE`). Parts of `im/telegram/plugin/tgcalls-lite`
derive from Telegram's tgcalls (LGPL-3.0); its `NOTICE` says which.
