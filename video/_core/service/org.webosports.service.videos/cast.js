/* cast.js - casting a video to a TV (a DLNA/UPnP MediaRenderer), as the cast* methods of
 * org.webosports.service.videos. The app (org.webosports.app.videoplayer) is the control point:
 *
 *   castFindRenderers (subscribe)  the renderers on the network, kept current  -> { renderers: [...] }
 *   castStart { rendererId, media }  hand a video over, play it   -> { session, castUrl }
 *   castStatus (subscribe) { session }  where the TV has got to   -> { session, state, positionMs, durationMs }
 *   castControl { session, action, positionMs? }  play|pause|stop|seek
 *   castStop { session }  stop the TV and give up what was served for it
 *
 * A renderer is found by SSDP (urn:schemas-upnp-org:device:MediaRenderer:1), its description read
 * for the friendlyName and the AVTransport controlURL. Playing is SetAVTransportURI + Play over
 * AVTransport SOAP, with DIDL-Lite metadata; the status is polled from GetTransportInfo and
 * GetPositionInfo. A server stream already has a URL the TV can fetch; a local file is served by the
 * scoped file server (httpserver.js) for as long as the cast lasts. The TV decodes what it can -
 * there is no transcoding - so a file it will not play comes back as FORMAT_UNSUPPORTED and the app
 * plays it on the device instead. Only renderers and links on private/link-local/loopback addresses
 * are used (ssdp.js), so a reply on the network cannot send the phone to the internet.
 */
"use strict";

const os = require("node:os");
const crypto = require("node:crypto");
const C = require("./contract.js");
const { CloudError } = require("./core.js");
const X = require("./xml.js");
const { localLocation, isLocalAddress } = require("./ssdp.js");

const MR = "urn:schemas-upnp-org:device:MediaRenderer:1";
const AVT = "urn:schemas-upnp-org:service:AVTransport:1";
const SEARCH_WAIT_MS = 2500;
const RESEARCH_MS = 15000;
const POLL_MS = 1000;
const UA = "LuneOS/1.0 UPnP/1.1 Videos/1.0";
const TRANSPORT_FAILED = "TRANSPORT_FAILED";

// --- time -----------------------------------------------------------------------------------

// ms -> "H:MM:SS" (an AVTransport REL_TIME).
function hms(ms) {
	const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
	const p2 = (n) => (n < 10 ? "0" + n : "" + n);
	return Math.floor(t / 3600) + ":" + p2(Math.floor(t / 60) % 60) + ":" + p2(t % 60);
}

// "H:MM:SS(.f)" -> ms, or null. "NOT_IMPLEMENTED" and the like give null.
function msFromHms(s) {
	const m = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(String(s || "").trim());
	if (!m) { return null; }
	const frac = m[4] ? Math.round(Number("0." + m[4]) * 1000) : 0;
	return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + frac;
}

// --- renderer descriptions ------------------------------------------------------------------

// A device description -> { id, name, model, icon, control } or null when it has no AVTransport.
function parseRenderer(text, location) {
	const doc = X.parse(text);
	const root = X.find(doc, "root");
	const urlBase = root ? X.childText(root, "URLBase") : "";
	const at = (rel) => {
		if (!rel) { return null; }
		try { return localLocation(new URL(rel, urlBase || location).href); } catch (e) { return null; }
	};
	for (const dev of X.findAll(doc, "device")) {
		const list = X.find(dev, "serviceList");
		for (const svc of list ? X.children(list, "service") : []) {
			if (!String(X.childText(svc, "serviceType")).startsWith("urn:schemas-upnp-org:service:AVTransport:")) { continue; }
			const control = at(X.childText(svc, "controlURL"));
			const udn = String(X.childText(dev, "UDN") || "").replace(/^uuid:/i, "").trim();
			if (!control || !udn || udn.includes("|")) { continue; }
			let icon;
			const icons = X.find(dev, "iconList");
			for (const i of icons ? X.children(icons, "icon") : []) {
				if (/png|jpe?g/i.test(X.childText(i, "mimetype") || "")) { icon = at(X.childText(i, "url")) || icon; }
			}
			return { id: udn, name: C.text(X.childText(dev, "friendlyName"), 200) || "TV",
				model: C.text(X.childText(dev, "modelName"), 200), icon, control, online: true, canSeek: true };
		}
	}
	return null;
}

// --- SOAP -----------------------------------------------------------------------------------

// One AVTransport action on `control`. -> the <ActionResponse> element; throws a CloudError with a
// cast error code on a UPnP fault, or RENDERER_UNREACHABLE when the TV does not answer.
async function soap(http, control, action, args) {
	const body = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
		"<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
		"s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:" + action + " xmlns:u=\"" + AVT + "\">" +
		Object.entries(args).map(([k, v]) => "<" + k + ">" + X.escape(String(v)) + "</" + k + ">").join("") +
		"</u:" + action + "></s:Body></s:Envelope>";
	let r;
	try {
		r = await http.request({ method: "POST", url: control, body, timeoutMs: 15000, accept: [500], errorCode: C.ERRORS.CAST_FAILED,
			headers: { "Content-Type": "text/xml; charset=\"utf-8\"", SOAPAction: "\"" + AVT + "#" + action + "\"", "User-Agent": UA } });
	} catch (e) {
		if (e && e.errorCode === TRANSPORT_FAILED) {
			throw new CloudError(C.ERRORS.RENDERER_UNREACHABLE, "The TV does not answer. Check it is on and on the network.");
		}
		throw new CloudError(C.ERRORS.CAST_FAILED, (e && e.message) || "The cast failed.");
	}
	const doc = X.parse(r.text);
	const resp = X.find(doc, action + "Response");
	if (resp) { return resp; }
	if (r.status === 500 || X.find(doc, "Fault")) {
		const code = parseInt(X.childText(X.find(doc, "UPnPError") || { children: [] }, "errorCode"), 10);
		throw new CloudError(faultCode(code), "The TV would not play this (UPnP " + (isFinite(code) ? code : "error") + ").", { upnp: code });
	}
	throw new CloudError(C.ERRORS.CAST_FAILED, "The TV's reply makes no sense.");
}

// A UPnP AVTransport error code -> a cast error code.
function faultCode(code) {
	if (code === 705) { return C.ERRORS.RENDERER_BUSY; }         // transport is locked
	if ([703, 704, 714, 716, 717].includes(code)) { return C.ERRORS.FORMAT_UNSUPPORTED; } // bad/illegal/absent content
	return C.ERRORS.CAST_FAILED;
}

// --- DIDL-Lite metadata ----------------------------------------------------------------------

function buildDidl({ title, url, mime, subtitles }) {
	const proto = "http-get:*:" + (mime || "video/mpeg") + ":*";
	const caption = subtitles.map((s) => "<sec:CaptionInfoEx sec:type=\"" + s.format + "\">" + X.escape(s.url) + "</sec:CaptionInfoEx>").join("");
	const subRes = subtitles.map((s) => "<res protocolInfo=\"http-get:*:" + (s.format === "vtt" ? "text/vtt" : "text/srt") + ":*\">" + X.escape(s.url) + "</res>").join("");
	return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
		"xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\" " +
		"xmlns:sec=\"http://www.sec.co.kr/\"><item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
		"<dc:title>" + X.escape(title) + "</dc:title><upnp:class>object.item.videoItem</upnp:class>" +
		caption + "<res protocolInfo=\"" + proto + "\">" + X.escape(url) + "</res>" + subRes +
		"</item></DIDL-Lite>";
}

const subFormat = (s) => (s && s.format === "vtt" ? "vtt" : "srt");

// --- transport state -------------------------------------------------------------------------

// GetTransportInfo + where it is -> the engine state the app shows. Once a video has played, a stop
// is taken as the end (the app then finalises progress), a distinction AVTransport does not draw.
function mapState({ state, status }, positionMs, durationMs, sess) {
	if (status === "ERROR_OCCURRED") { return { state: "error", errorCode: C.ERRORS.CAST_FAILED }; }
	switch (String(state || "").toUpperCase()) {
	case "TRANSITIONING": return { state: "buffering" };
	case "PLAYING": sess.played = true; return { state: "playing" };
	case "PAUSED_PLAYBACK": case "PAUSED_RECORDING": return { state: "paused" };
	case "STOPPED": return { state: sess.played ? "ended" : "stopped" };
	case "NO_MEDIA_PRESENT": return { state: "stopped" };
	default: return { state: "buffering" };
	}
}

// --- the cast module -------------------------------------------------------------------------

function createCast({ ssdp, http, log = console, fileServer = null, appIds = null, interfaces = os.networkInterfaces,
	setInterval = global.setInterval, clearInterval = global.clearInterval, searchWaitMs = SEARCH_WAIT_MS, researchMs = RESEARCH_MS, pollMs = POLL_MS } = {}) {

	// The device's LAN address the renderer at `control` can reach: an IPv4 on a private interface,
	// the one on the renderer's own subnet first.
	function lanHostFor(control) {
		const ifs = interfaces() || {};
		const addrs = [];
		for (const name of Object.keys(ifs)) {
			for (const a of ifs[name] || []) {
				if ((a.family === "IPv4" || a.family === 4) && !a.internal && isLocalAddress(a.address)) { addrs.push(a.address); }
			}
		}
		if (!addrs.length) { return null; }
		let rhost = "";
		try { rhost = new URL(control).hostname; } catch (e) { rhost = ""; }
		const net24 = (ip) => ip.split(".").slice(0, 3).join(".");
		return (rhost && addrs.find((a) => net24(a) === net24(rhost))) || addrs[0];
	}

	// --- discovery, shared by every findRenderers subscription ---
	const renderers = (() => {
		let map = new Map();
		const listeners = new Set();
		let loop = null, searching = null;

		const list = () => Array.from(map.values()).map((r) => C.renderer(r)).filter(Boolean)
			.sort((a, b) => a.name.localeCompare(b.name));

		async function searchOnce() {
			if (!ssdp) { return; }
			const found = await ssdp.search(MR, searchWaitMs);
			const next = new Map();
			await Promise.all(found.map(async (f) => {
				try {
					const r = await http.request({ url: f.location, timeoutMs: 5000, headers: { "User-Agent": UA } });
					const rend = parseRenderer(r.text, f.location);
					if (rend && !next.has(rend.id)) { next.set(rend.id, rend); }
				} catch (e) { log.error("cast: no description from a renderer: " + ((e && e.errorCode) || e)); }
			}));
			map = next;
			const l = list();
			for (const fn of listeners) { try { fn(l); } catch (e) { log.error("cast: a renderer listener threw: " + ((e && e.stack) || e)); } }
		}
		function refresh() {
			if (!searching) { searching = searchOnce().catch((e) => log.error("cast: search failed: " + ((e && e.message) || e))).finally(() => { searching = null; }); }
			return searching;
		}
		return {
			list,
			refresh,
			add(fn) {
				listeners.add(fn);
				if (!loop && ssdp) { loop = setInterval(refresh, researchMs); if (loop && loop.unref) { loop.unref(); } }
				refresh();
				return () => { listeners.delete(fn); if (listeners.size === 0 && loop) { clearInterval(loop); loop = null; } };
			},
			async get(id) {
				if (!map.has(id)) { await refresh(); }
				return map.get(id) || null;
			},
			_set(arr) { map = new Map((arr || []).map((r) => [r.id, r])); },
		};
	})();

	// --- sessions ---
	const sessions = new Map();

	async function pollOnce(sess) {
		const ti = await soap(http, sess.control, "GetTransportInfo", { InstanceID: 0 });
		const state = X.childText(ti, "CurrentTransportState");
		const status = X.childText(ti, "CurrentTransportStatus");
		let positionMs = 0, durationMs = sess.durationMs || 0;
		try {
			const pi = await soap(http, sess.control, "GetPositionInfo", { InstanceID: 0 });
			positionMs = msFromHms(X.childText(pi, "RelTime")) || 0;
			const d = msFromHms(X.childText(pi, "TrackDuration"));
			if (d) { durationMs = d; }
		} catch (e) { /* some renderers answer no position while transitioning */ }
		sess.durationMs = durationMs;
		const mapped = mapState({ state, status }, positionMs, durationMs, sess);
		sess.lastState = mapped.state;
		return Object.assign({ positionMs, durationMs }, mapped);
	}

	function startPoll(sess) {
		if (sess.poll) { return; }
		sess.poll = setInterval(async () => {
			let st;
			try { st = await pollOnce(sess); }
			catch (e) { st = { state: "error", positionMs: 0, durationMs: sess.durationMs || 0, errorCode: (e && e.errorCode) || C.ERRORS.RENDERER_UNREACHABLE }; }
			for (const push of sess.watchers) { push(st); }
		}, pollMs);
		if (sess.poll && sess.poll.unref) { sess.poll.unref(); }
	}
	function stopPoll(sess) { if (sess.poll) { clearInterval(sess.poll); sess.poll = null; } }

	async function start({ rendererId, media }) {
		media = media || {};
		const rend = await renderers.get(String(rendererId || ""));
		if (!rend) { throw new CloudError(C.ERRORS.RENDERER_UNREACHABLE, "That TV is not on the network now."); }

		const tokens = [];
		const subtitles = [];
		let url, mime;
		const subsIn = Array.isArray(media.subtitles) ? media.subtitles : [];
		try {
			if (media.localPath) {
				if (!fileServer || typeof media.localPath !== "string" || media.localPath[0] !== "/") {
					throw new CloudError(C.ERRORS.NO_LOCAL_SERVER, "This file cannot be served to the TV.");
				}
				const host = lanHostFor(rend.control);
				if (!host) { throw new CloudError(C.ERRORS.NO_LOCAL_SERVER, "This device has no network address the TV can reach."); }
				const pub = await fileServer.publish(media.localPath, { mime: C.text(media.mimeType, 100) });
				tokens.push(pub.token);
				url = fileServer.url(pub.token, host);
				mime = pub.mime;
				for (const s of subsIn) {
					if (s && typeof s.localPath === "string" && s.localPath[0] === "/") {
						const sp = await fileServer.publish(s.localPath, { mime: subFormat(s) === "vtt" ? "text/vtt" : "application/x-subrip" });
						tokens.push(sp.token);
						subtitles.push({ url: fileServer.url(sp.token, host), format: subFormat(s) });
					} else if (s && C.isLink(s.url)) {
						subtitles.push({ url: s.url, format: subFormat(s) });
					}
				}
			} else if (C.isLink(media.url)) {
				url = media.url;
				mime = C.text(media.mimeType, 100) || "";
				for (const s of subsIn) { if (s && C.isLink(s.url)) { subtitles.push({ url: s.url, format: subFormat(s) }); } }
			} else {
				throw new CloudError("BAD_ARGS", "cast needs a url or a localPath");
			}
			const didl = buildDidl({ title: C.text(media.title, 500) || "Video", url, mime, subtitles });
			await soap(http, rend.control, "SetAVTransportURI", { InstanceID: 0, CurrentURI: url, CurrentURIMetaData: didl });
			await soap(http, rend.control, "Play", { InstanceID: 0, Speed: 1 });
		} catch (e) {
			for (const t of tokens) { if (fileServer) { fileServer.release(t); } }
			throw e;
		}

		const id = crypto.randomBytes(12).toString("hex");
		const sess = { id, control: rend.control, canSeek: rend.canSeek !== false, tokens,
			watchers: new Set(), poll: null, played: false, lastState: "buffering", durationMs: C.count(media.durationMs) || 0 };
		sessions.set(id, sess);
		const startMs = C.count(media.startMs) || 0;
		if (startMs > 0 && sess.canSeek) {
			soap(http, rend.control, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: hms(startMs) })
				.catch((e) => log.error("cast: the start seek failed: " + ((e && e.errorCode) || e)));
		}
		return { session: id, castUrl: url };
	}

	async function control({ session, action, positionMs }) {
		const sess = sessions.get(String(session || ""));
		if (!sess) { throw new CloudError(C.ERRORS.NO_SESSION, "That cast is not running."); }
		if (action === "play") { await soap(http, sess.control, "Play", { InstanceID: 0, Speed: 1 }); }
		else if (action === "pause") { await soap(http, sess.control, "Pause", { InstanceID: 0 }); }
		else if (action === "stop") { await soap(http, sess.control, "Stop", { InstanceID: 0 }); }
		else if (action === "seek") {
			if (!sess.canSeek) { return {}; }
			await soap(http, sess.control, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: hms(C.count(positionMs) || 0) });
		} else { throw new CloudError("BAD_ARGS", "unknown cast action"); }
		return {};
	}

	async function stop({ session }) {
		const sess = sessions.get(String(session || ""));
		if (!sess) { return {}; }
		sessions.delete(sess.id);
		stopPoll(sess);
		try { await soap(http, sess.control, "Stop", { InstanceID: 0 }); }
		catch (e) { log.error("cast: stopping the TV failed: " + ((e && e.errorCode) || e)); }
		for (const t of sess.tokens) { if (fileServer) { fileServer.release(t); } }
		return {};
	}

	const allow = appIds || undefined;
	const methods = {
		castFindRenderers: {
			allow, subscribable: true, timeoutMs: 12000,
			handler: async (params, ctx) => {
				if (!params.subscribe) { await renderers.refresh(); return { renderers: renderers.list() }; }
				const push = (list) => ctx.subscription.push({ returnValue: true, renderers: list });
				const remove = renderers.add(push);
				ctx.subscription.onCancel(remove);
				return { renderers: renderers.list() };
			},
		},
		castStart: { allow, timeoutMs: 30000, handler: (params) => start(params) },
		castStatus: {
			allow, subscribable: true, timeoutMs: 12000,
			handler: async (params, ctx) => {
				const sess = sessions.get(String(params.session || ""));
				if (!sess) { throw new CloudError(C.ERRORS.NO_SESSION, "That cast is not running."); }
				if (!params.subscribe) { return Object.assign({ session: sess.id }, C.castState(await pollOnce(sess))); }
				const push = (st) => ctx.subscription.push(Object.assign({ returnValue: true, session: sess.id }, C.castState(st)));
				sess.watchers.add(push);
				ctx.subscription.onCancel(() => { sess.watchers.delete(push); if (sess.watchers.size === 0) { stopPoll(sess); } });
				startPoll(sess);
				// The first reply is quick (a poll is a round trip to the TV); the real states push in.
				return Object.assign({ session: sess.id }, C.castState({ state: sess.lastState, durationMs: sess.durationMs }));
			},
		},
		castControl: { allow, timeoutMs: 15000, handler: (params) => control(params) },
		castStop: { allow, timeoutMs: 15000, handler: (params) => stop(params) },
	};

	return { methods, renderers, sessions,
		_test: { parseRenderer, buildDidl, mapState, faultCode, hms, msFromHms, lanHostFor, pollOnce, soap } };
}

module.exports = { createCast, parseRenderer, buildDidl, mapState, faultCode, hms, msFromHms, soap, MR, AVT };
