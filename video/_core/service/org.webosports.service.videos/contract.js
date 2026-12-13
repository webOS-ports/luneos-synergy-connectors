/* contract.js - the shapes every video provider answers in, checked before they leave the service.
 *
 * Videos (org.webosports.app.videoplayer) draws every service from these alone, so what a provider
 * returns is cut down to them here: unknown fields go, wrong types go, an item with no id or title
 * goes. A provider's bug then shows as a missing tile, not as a broken screen.
 *
 *   section { id, title, layout: "row" | "grid" }
 *   item    { id, kind, title, subtitle?, description?, artwork: { poster?, thumb?, backdrop? },
 *             durationMs?, year?, seriesTitle?, season?, episode?, progress?: { positionMs, watched },
 *             playable, hasChildren, webUrl?, lastPlayedAt? (ISO time the user last watched it) }
 *   stream  { url, protocol: "hls" | "dash" | "progressive", mime?, subtitles: [{ url, label, lang,
 *             format: "srt" | "vtt", default }], startMs?, expiresAt?, session?, drm: null }
 *   download { url, ext, mime?, subtitles: as a stream's }: one file to keep on the device, `ext`
 *             its extension (no dot, one of DOWNLOAD_EXTS)
 *
 * Links (artwork, stream, subtitles, webUrl) must be http or https: Videos loads them as they are,
 * with no headers, so a provider that needs a token puts it in the link.
 */
"use strict";

const KINDS = ["collection", "show", "season", "episode", "movie", "video", "channel", "live"];
const LAYOUTS = ["row", "grid"];
const PROTOCOLS = ["hls", "dash", "progressive"];
const SUBTITLE_FORMATS = ["srt", "vtt"];
// The extensions a download is saved with: the containers Videos lists in its library.
const DOWNLOAD_EXTS = ["mp4", "m4v", "mov", "3gp", "mkv", "webm", "avi", "mpg", "mpeg", "ts", "m2ts", "mts", "ogv", "flv", "wmv", "asf"];
// What servers call them otherwise (Jellyfin's and Plex's container names), and the types.
const EXT_ALIASES = { matroska: "mkv", mpegts: "ts", quicktime: "mov", ogg: "ogv", "3gpp": "3gp" };
const MIME_EXTS = { "video/mp4": "mp4", "video/x-m4v": "m4v", "video/quicktime": "mov", "video/3gpp": "3gp",
	"video/x-matroska": "mkv", "video/webm": "webm", "video/x-msvideo": "avi", "video/avi": "avi", "video/mpeg": "mpg",
	"video/mp2t": "ts", "video/ogg": "ogv", "video/x-flv": "flv", "video/x-ms-wmv": "wmv", "video/x-ms-asf": "asf" };
const MAX_TEXT = 4000;

// The error codes the service answers with, beyond _cloudcore's (MISSING_ARGS, BAD_ARGS,
// NOT_SUPPORTED, PERMISSION_DENIED, TIMEOUT).
const ERRORS = {
	AUTH_EXPIRED: "AUTH_EXPIRED",           // the server no longer takes the sign-in: add the account again
	NOT_FOUND: "NOT_FOUND",                 // the item or source is gone
	GEO_BLOCKED: "GEO_BLOCKED",             // not offered where the device is
	DRM_REQUIRED: "DRM_REQUIRED",           // the item needs a protected player
	SERVER_UNREACHABLE: "SERVER_UNREACHABLE", // no reply from the server (address, network, server down)
	SERVER_ERROR: "SERVER_ERROR",           // the server answered with an error
	NO_SOURCE: "NO_SOURCE",                 // no such source (account gone, server not found)
	// Casting (cast* methods): the renderer side.
	RENDERER_UNREACHABLE: "RENDERER_UNREACHABLE", // the TV is not on the network now, or does not answer
	RENDERER_BUSY: "RENDERER_BUSY",         // the TV is playing something it will not give up
	FORMAT_UNSUPPORTED: "FORMAT_UNSUPPORTED", // the TV will not play this file (no transcoding here)
	NO_LOCAL_SERVER: "NO_LOCAL_SERVER",     // a local file cannot be served to the TV (no LAN address)
	CAST_FAILED: "CAST_FAILED",             // the cast failed for another reason
	NO_SESSION: "NO_SESSION",               // no such cast session (ended, or never started)
};

const isLink = (s) => typeof s === "string" && /^https?:\/\/[^\s/?#]+[^\s]*$/i.test(s);

function text(v, max = MAX_TEXT) {
	if (typeof v !== "string" && typeof v !== "number") { return undefined; }
	const s = String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
	if (!s) { return undefined; }
	return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function count(v) {
	return (typeof v === "number" && isFinite(v) && v >= 0) ? Math.round(v) : undefined;
}

// Copy the fields that are set; leave out the rest (so the JSON stays small).
function pick(out, key, value) {
	if (value !== undefined && value !== null) { out[key] = value; }
	return out;
}

function section(raw) {
	if (!raw || typeof raw !== "object") { return null; }
	const id = text(raw.id, 512), title = text(raw.title, 200);
	if (!id || !title) { return null; }
	return { id, title, layout: LAYOUTS.includes(raw.layout) ? raw.layout : "grid" };
}

function item(raw) {
	if (!raw || typeof raw !== "object") { return null; }
	const id = text(raw.id, 512), title = text(raw.title, 500);
	if (!id || !title) { return null; }
	const kind = KINDS.includes(raw.kind) ? raw.kind : "video";
	const out = { id, kind, title };
	pick(out, "subtitle", text(raw.subtitle, 200));
	pick(out, "description", text(raw.description));
	const art = {};
	for (const k of ["poster", "thumb", "backdrop"]) {
		if (raw.artwork && isLink(raw.artwork[k])) { art[k] = raw.artwork[k]; }
	}
	out.artwork = art;
	pick(out, "durationMs", count(raw.durationMs));
	pick(out, "year", count(raw.year));
	pick(out, "seriesTitle", text(raw.seriesTitle, 200));
	pick(out, "season", count(raw.season));
	pick(out, "episode", count(raw.episode));
	if (raw.progress && typeof raw.progress === "object") {
		const p = { positionMs: count(raw.progress.positionMs) || 0, watched: raw.progress.watched === true };
		if (p.positionMs > 0 || p.watched) { out.progress = p; }
	}
	const folder = ["collection", "show", "season", "channel"].includes(kind);
	out.playable = typeof raw.playable === "boolean" ? raw.playable : !folder;
	out.hasChildren = typeof raw.hasChildren === "boolean" ? raw.hasChildren : folder;
	if (isLink(raw.webUrl)) { out.webUrl = raw.webUrl; }
	pick(out, "lastPlayedAt", when(raw.lastPlayedAt));
	return out;
}

// A time a server gave (ISO text, or ms since 1970) as ISO text; nothing for what is not one, or
// for 1970 and before (servers send 0 or "0001-01-01T00:00:00" for never).
function when(v) {
	const t = typeof v === "number" ? v : (typeof v === "string" && v.length <= 64 ? Date.parse(v) : NaN);
	return isFinite(t) && t > 0 && t < 8.64e15 ? new Date(t).toISOString() : undefined;
}

function items(list) {
	return (Array.isArray(list) ? list : []).map(item).filter(Boolean);
}

function cursor(v) {
	return (typeof v === "string" && v !== "" && v.length <= 2048) ? v : null;
}

function page(raw) {
	raw = raw || {};
	const out = { items: items(raw.items) };
	out.nextCursor = cursor(raw.nextCursor);
	return out;
}

function stream(raw) {
	if (!raw || typeof raw !== "object" || !isLink(raw.url)) { return null; }
	const out = { url: raw.url, protocol: PROTOCOLS.includes(raw.protocol) ? raw.protocol : "progressive" };
	pick(out, "mime", text(raw.mime, 100));
	out.subtitles = subtitles(raw.subtitles);
	pick(out, "startMs", count(raw.startMs));
	if (typeof raw.expiresAt === "string" && !isNaN(Date.parse(raw.expiresAt))) { out.expiresAt = raw.expiresAt; }
	// Opaque to Videos: handed back with reportProgress so the provider knows the playback.
	if (raw.session && typeof raw.session === "object") {
		const s = JSON.stringify(raw.session);
		if (s.length <= 2048) { out.session = JSON.parse(s); }
	}
	out.drm = null;
	return out;
}

function subtitles(list) {
	return (Array.isArray(list) ? list : []).filter((s) => s && isLink(s.url)).map((s) => {
		const sub = { url: s.url, format: SUBTITLE_FORMATS.includes(s.format) ? s.format : "vtt", default: s.default === true };
		pick(sub, "label", text(s.label, 100));
		pick(sub, "lang", text(s.lang, 20));
		return sub;
	});
}

// A name a server gave for a container ("mkv", "Matroska", "mov,mp4,m4a": the first that is one),
// as an extension of DOWNLOAD_EXTS; nothing for what is not one.
function extOf(v) {
	if (typeof v !== "string") { return undefined; }
	for (const part of v.toLowerCase().split(",")) {
		const e = part.trim().replace(/^\./, "");
		const known = EXT_ALIASES[e] || e;
		if (DOWNLOAD_EXTS.includes(known)) { return known; }
	}
	return undefined;
}

// A file to keep: the extension the provider gave, else the one its link ends in, else its
// type's, else mp4.
function download(raw) {
	if (!raw || typeof raw !== "object" || !isLink(raw.url)) { return null; }
	const mime = text(raw.mime, 100);
	let fromLink;
	try { fromLink = extOf((/\.([a-z0-9]{2,5})$/i.exec(new URL(raw.url).pathname) || [])[1]); } catch (e) { fromLink = undefined; }
	const out = { url: raw.url,
		ext: extOf(raw.ext) || fromLink || (mime && MIME_EXTS[mime.toLowerCase().split(";")[0].trim()]) || "mp4" };
	pick(out, "mime", mime);
	out.subtitles = subtitles(raw.subtitles);
	return out;
}

// A renderer (a TV) as cast/findRenderers answers it, cut to what Videos draws (Cast.js): the UDN
// and a name are needed, the rest is left out when it is not set. name/model come off a device
// description on the network, so they are capped; the icon is kept only when it is an http link.
const CAST_STATES = ["buffering", "playing", "paused", "stopped", "ended", "error"];

function renderer(raw) {
	if (!raw || typeof raw !== "object") { return null; }
	const id = text(raw.id, 512), name = text(raw.name, 200);
	if (!id || !name) { return null; }
	const out = { id, name };
	pick(out, "model", text(raw.model, 200));
	if (isLink(raw.icon)) { out.icon = raw.icon; }
	out.canSeek = raw.canSeek !== false;
	out.online = raw.online !== false;
	return out;
}

// The renderer's transport, as cast/status answers it: the state Cast.js maps to the engine, the
// place it has got to, and an error code when the TV reported one.
function castState(raw) {
	raw = raw || {};
	const out = { state: CAST_STATES.includes(raw.state) ? raw.state : "stopped" };
	out.positionMs = count(raw.positionMs) || 0;
	out.durationMs = count(raw.durationMs) || 0;
	pick(out, "errorCode", text(raw.errorCode, 80));
	return out;
}

function features(raw) {
	raw = raw || {};
	return {
		search: raw.search === true,
		progress: raw.progress === true,
		continueWatching: raw.continueWatching === true,
		live: raw.live === true,
		// Its videos can be kept on the device (resolveDownload).
		download: raw.download === true,
	};
}

module.exports = { KINDS, LAYOUTS, PROTOCOLS, DOWNLOAD_EXTS, CAST_STATES, ERRORS, isLink, text, count, section, item, items, page, stream,
	download, extOf, features, renderer, castState, cursor, when };
