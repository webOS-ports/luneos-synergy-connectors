/* YouTube, as a provider of org.webosports.service.videos, through the Music service
 * (spotify-webos-service on 127.0.0.1:8730), which already talks to YouTube for Music.
 *
 * This uses YouTube's unofficial interface (InnerTube), as NewPipe and yt-dlp do: it is against
 * YouTube's terms of service and may stop working whenever YouTube changes it. It is opt-in: the
 * provider and its account template come in their own package (synergy-video-youtube), which is not
 * in the default image. Nothing is signed in to and nothing is downloaded; no API key is used.
 *
 *   add       GET  /providers: the Music service is there and has YouTube
 *   sections  "Live News" and "Live Music": GET /provider/youtube/search?q=news|music&filter=live
 *             (streams that are on now)
 *   search    GET  /provider/youtube/search?q=&limit= (videos, and streams that are on now)
 *   play      POST /provider/youtube/resolveVideo {trackId, maxHeight}: a progressive H.264 file,
 *             or YouTube's HLS cut to its H.264 variants (http://127.0.0.1:8730/ythls?...)
 *
 * An item's id is the YouTube video id. A result with no length is a live stream ("live"). The
 * search has no pages: one answer of at most 40. What was listed is kept (200 items), for getItem.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const base = fs.existsSync(path.join(__dirname, "../contract.js")) ? path.join(__dirname, "..")
	: path.join(__dirname, "../../_core/service/org.webosports.service.videos");
const { CloudError } = require(path.join(base, "core.js"));
const C = require(path.join(base, "contract.js"));

const MUSIC = "http://127.0.0.1:8730";
const SECTIONS = [
	{ id: "live-news", title: "Live News", layout: "row", query: "news" },
	{ id: "live-music", title: "Live Music", layout: "row", query: "music" },
];
const SEARCH_MAX = 40;
const MAX_HEIGHT = 720;
const KEEP = 200;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const NO_MUSIC = "YouTube in Videos needs the Music service (spotify-webos-service), which is not running.";

const isId = (s) => typeof s === "string" && ID_RE.test(s);

function toItem(t) {
	if (!t || !isId(t.id) || typeof t.title !== "string" || !t.title.trim()) { return null; }
	const ms = typeof t.duration_ms === "number" && t.duration_ms > 0 ? t.duration_ms : 0;
	const thumb = C.isLink(t.thumbnail) && /^https:/i.test(t.thumbnail) ? t.thumbnail : "https://i.ytimg.com/vi/" + t.id + "/hqdefault.jpg";
	return {
		id: t.id, kind: ms ? "video" : "live", title: t.title,
		subtitle: C.text(t.artist, 200) || undefined,
		description: C.text(t.published, 100) || undefined,
		artwork: { thumb, poster: thumb },
		durationMs: ms || undefined,
		playable: true, hasChildren: false,
		webUrl: "https://www.youtube.com/watch?v=" + t.id,
	};
}

// Whether an error is the connection being refused: nothing listens on the Music service's port.
function refused(e) {
	for (let c = e, n = 0; c && n < 4; c = c.cause, n++) {
		if (c.code === "ECONNREFUSED") { return true; }
	}
	return false;
}

// A call to the Music service. Its not being there is said as such.
async function music(http, opts) {
	const o = Object.assign({ headers: { Accept: "application/json" } }, opts, { url: MUSIC + opts.path });
	delete o.path;
	try {
		return await http.json(o);
	} catch (e) {
		if (refused(e)) { throw new CloudError(C.ERRORS.SERVER_UNREACHABLE, NO_MUSIC); }
		throw e;
	}
}

function createProvider() {
	const seen = new Map();

	function keep(items) {
		for (const it of items) {
			seen.delete(it.id);
			seen.set(it.id, it);
		}
		while (seen.size > KEEP) { seen.delete(seen.keys().next().value); }
		return items;
	}

	async function search(http, query, filter, limit) {
		const q = String(query || "").trim();
		if (!q) { return { items: [], nextCursor: null }; }
		const qs = new URLSearchParams({ q, limit: String(Math.max(1, Math.min(limit || SEARCH_MAX, SEARCH_MAX))) });
		if (filter) { qs.set("filter", filter); }
		const r = await music(http, { path: "/provider/youtube/search?" + qs.toString(), timeoutMs: 20000 });
		const items = (r && Array.isArray(r.tracks) ? r.tracks : []).map(toItem).filter(Boolean);
		return { items: keep(filter === "live" ? items.map((i) => Object.assign(i, { kind: "live" })) : items), nextCursor: null };
	}

	const p = {
		id: "youtube",
		templateId: "org.webosports.video.youtube",
		name: "YouTube",
		needsToken: false,

		// Nothing to sign in to. The account is only added when the Music service, which does the
		// talking to YouTube, is there.
		async login(args, deps) {
			const r = await music(deps.http, { path: "/providers", timeoutMs: 5000 });
			if (!r || !Array.isArray(r.providers) || !r.providers.some((x) => x && x.id === "youtube")) {
				throw new CloudError(C.ERRORS.SERVER_ERROR, "The Music service here has no YouTube.");
			}
			return { username: "youtube", alias: "YouTube", credentials: { common: { kind: "youtube" } } };
		},

		features() {
			return { search: true, progress: false, continueWatching: false, live: true };
		},

		async listSections() {
			return SECTIONS.map((s) => ({ id: s.id, title: s.title, layout: s.layout }));
		},

		async listItems(ctx, { sectionId, limit }) {
			const s = SECTIONS.find((x) => x.id === sectionId);
			if (!s) { throw new CloudError(C.ERRORS.NOT_FOUND, "No such section."); }
			return search(ctx.http, s.query, "live", limit);
		},

		async getItem(ctx, { itemId }) {
			return seen.get(itemId) || null;
		},

		async search(ctx, { query, limit }) {
			return search(ctx.http, query, "", limit);
		},

		async resolve(ctx, { itemId, prefer }) {
			if (!isId(itemId)) { throw new CloudError(C.ERRORS.NOT_FOUND, "That is not a YouTube video."); }
			const want = prefer && prefer.maxHeight > 0 ? Math.min(prefer.maxHeight, MAX_HEIGHT) : MAX_HEIGHT;
			let r;
			try {
				r = await music(ctx.http, { method: "POST", path: "/provider/youtube/resolveVideo", json: { trackId: itemId, maxHeight: want },
					timeoutMs: 60000 });
			} catch (e) {
				if (e && typeof e.status === "number") {
					throw new CloudError(C.ERRORS.SERVER_ERROR, "YouTube gave no stream for this video that this phone can play. " +
						"YouTube may have changed its unofficial interface.");
				}
				throw e;
			}
			// A reply without a link is refused by the contract (contract.stream).
			return r.protocol === "hls" ? { url: r.url, protocol: "hls", mime: "application/x-mpegURL" }
				: { url: r.url, protocol: "progressive", mime: "video/mp4" };
		},
	};
	p._test = { reset: () => seen.clear(), seen };
	return p;
}

module.exports = createProvider();
Object.assign(module.exports._test, { SECTIONS, MUSIC, MAX_HEIGHT, toItem, isId, createProvider });
