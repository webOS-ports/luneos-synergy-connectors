/* drive.js - a Google Drive client that authenticates with the user's own web-session cookies
 * (from cookies.js) instead of an OAuth token, by calling Google's first-party internal Drive
 * endpoints the way the Drive web app does.
 *
 * PROTOTYPE / EXPERIMENTAL. The official googleapis.com/drive/v3 API takes an OAuth Bearer token,
 * which the cookie session does not have. The Drive *web app* instead calls an internal mirror,
 * "v2internal", on clients6.google.com, authenticated by:
 *   - the session Cookie header (SID/HSID/SSID/__Secure-1PSID/SAPISID ... from cookies.js),
 *   - an Authorization: SAPISIDHASH header (also from cookies.js), hashed over the web origin,
 *   - X-Goog-AuthUser (which signed-in account index), and
 *   - an API key (?key=), which is the Drive web app's own browser key, embedded in its page.
 * These endpoints are UNDOCUMENTED and Google reshapes them without notice; the request shapes
 * here follow the public Drive API v2 (which v2internal mirrors) and MUST be validated against
 * live traffic before anything depends on them. That is why every network call goes through an
 * injectable `request` transport: the tests pin exactly what this sends and how it parses a
 * response, and the on-device live check (drive-ls.js) swaps in the real https transport.
 *
 *   const { createDrive } = require("./drive.js");
 *   const d = createDrive({ jar, apiKey });          // jar from cookies.js readCookies()
 *   const { files } = await d.listFiles({ parent: "root" });
 *   const bytes = await d.download(files[0].id);
 *
 * This file knows nothing of the on-disk cookie store; it is handed a jar and talks HTTP.
 */
"use strict";

const https = require("node:https");
const { cookieHeader, sapisidAuth } = require("./cookies.js");

const DEFAULTS = {
	origin: "https://drive.google.com",                       // the web app origin SAPISIDHASH signs over
	base: "https://clients6.google.com/drive/v2internal",     // the web app's internal Drive mirror
	authUser: 0,                                              // X-Goog-AuthUser: which signed-in account
	// v2internal methods are GATED behind this header (confirmed on-device: without it the call is a
	// 403 "Requests to this API method ... are blocked"). It is the dated web-frontend build id,
	// scraped from the Drive page (discoverClientVersion). Google rejects a stale/absent one.
	clientVersion: null,                                      // e.g. "drive.web-frontend_20261116.13_p2"
	// Content download goes to a SEPARATE host (confirmed on-device): clients6/v2internal alt=media
	// and the item downloadUrl both 401 (OAuth-only), but the cookie-authed content host serves the
	// bytes. Google-native docs (Docs/Sheets/Slides) have no direct download and need export instead.
	downloadBase: "https://drive.usercontent.google.com/download",
	// The fields we ask back for a listing, named the Drive API v2 way (title/fileSize/modifiedDate).
	// Confirmed on-device: v2internal rejects "trashed"/"shared" in the field selection (trashed
	// status lives under labels(trashed)); trashed filtering stays in the `q`, not the fields.
	listFields: "nextPageToken,items(id,title,mimeType,fileSize,modifiedDate,parents(id),iconLink,thumbnailLink,downloadUrl,labels(trashed))",
	fileFields: "id,title,mimeType,fileSize,modifiedDate,parents(id),iconLink,thumbnailLink,downloadUrl,exportLinks,labels(trashed)",
	pageSize: 100,
};

const FOLDER_MIME = "application/vnd.google-apps.folder";
const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

// Native Google docs can't be downloaded, only exported. Preferred export MIME per doc type
// (Office/image formats); callers can override with exportMime.
const EXPORT_DEFAULTS = {
	"application/vnd.google-apps.document":     "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
	"application/vnd.google-apps.spreadsheet":  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",       // .xlsx
	"application/vnd.google-apps.presentation": "application/vnd.openxmlformats-officedocument.presentationml.presentation", // .pptx
	"application/vnd.google-apps.drawing":      "image/png",
	"application/vnd.google-apps.script":       "application/vnd.google-apps.script+json",
};

// A Google-native doc (Docs/Sheets/Slides/…): a google-apps type that is not a folder.
function isNativeDoc(mime) {
	return typeof mime === "string" && mime.indexOf(GOOGLE_APPS_PREFIX) === 0 && mime !== FOLDER_MIME;
}

// The content host serves a big file behind an HTML "can't scan for viruses" interstitial whose
// form re-requests the same download with a confirm token (and a uuid). Parse the form so the
// download can be passed through. Returns { action, params } or null if this isn't that page.
function decodeEntities(s) { return String(s).replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, "\""); }
function parseConfirm(html, baseUrl) {
	if (!/name="confirm"|[?&]confirm=/.test(html)) { return null; }
	const actionM = html.match(/<form[^>]*\baction="([^"]+)"/i);
	const params = {};
	for (const m of html.matchAll(/<input\b[^>]*\bname="([^"]+)"[^>]*\bvalue="([^"]*)"[^>]*>/gi)) { params[m[1]] = decodeEntities(m[2]); }
	for (const m of html.matchAll(/<input\b[^>]*\bvalue="([^"]*)"[^>]*\bname="([^"]+)"[^>]*>/gi)) { if (!(m[2] in params)) { params[m[2]] = decodeEntities(m[1]); } }
	if (!params.confirm) { const c = html.match(/[?&]confirm=([0-9A-Za-z_-]+)/); if (c) { params.confirm = c[1]; } }
	if (!params.uuid) { const u = html.match(/[?&]uuid=([0-9A-Za-z-]+)/); if (u) { params.uuid = u[1]; } }
	if (!params.confirm) { return null; }
	const action = actionM ? new URL(decodeEntities(actionM[1]), baseUrl).href : baseUrl.split("?")[0];
	return { action, params };
}

// Default transport: one HTTPS request -> { status, headers, body:Buffer }. Swapped out in tests.
function httpsRequest(method, urlStr, headers, body) {
	return new Promise((resolve, reject) => {
		const u = new URL(urlStr);
		const req = https.request(
			{ method, hostname: u.hostname, path: u.pathname + u.search, headers },
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			}
		);
		req.on("error", reject);
		if (body) { req.write(body); }
		req.end();
	});
}

// Google guards first-party JSON with an anti-hijack prefix, ")]}'\n". Strip it before parsing.
function parseJson(buf) {
	let s = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf || "");
	if (s.startsWith(")]}'")) { s = s.slice(s.indexOf("\n") + 1); }
	return JSON.parse(s);
}

// A v2internal "items" entry -> a tidy record, without leaking the web API's field names upward.
function normalizeItem(it) {
	return {
		id: it.id,
		name: it.title,
		mimeType: it.mimeType,
		isFolder: it.mimeType === FOLDER_MIME,
		size: it.fileSize !== undefined ? Number(it.fileSize) : null,
		modified: it.modifiedDate || null,
		parents: Array.isArray(it.parents) ? it.parents.map((p) => p.id) : [],
		thumbnail: it.thumbnailLink || null,
		downloadUrl: it.downloadUrl || null,
		exportLinks: it.exportLinks || null,
		isNativeDoc: isNativeDoc(it.mimeType),
		shared: !!it.shared,
		trashed: !!(it.labels && it.labels.trashed) || !!it.trashed,
	};
}

function encodeQuery(params) {
	return Object.entries(params)
		.filter(([, v]) => v !== undefined && v !== null && v !== "")
		.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(String(v)))
		.join("&");
}

function createDrive(opts = {}) {
	const o = Object.assign({}, DEFAULTS, opts);
	const jar = o.jar || [];
	const request = o.request || httpsRequest;
	const now = o.now || Date.now;
	if (!o.apiKey) { throw new Error("createDrive: apiKey is required (the Drive web app browser key; see discoverApiKey)"); }

	// The headers every first-party call carries. Throws if the jar cannot sign (no SAPISID).
	function headers(extra) {
		const auth = sapisidAuth(jar, o.origin, now());
		if (!auth) { throw new Error("cookie jar cannot sign requests: no SAPISID/APISID present (not signed in?)"); }
		const cookie = cookieHeader(jar);
		if (!cookie) { throw new Error("cookie jar is empty"); }
		const base = {
			"Authorization": auth,
			"Cookie": cookie,
			"X-Goog-AuthUser": String(o.authUser),
			"Origin": o.origin,
			"Referer": o.origin + "/",
			"X-Goog-Api-Key": o.apiKey,
			"Accept": "application/json",
		};
		if (o.clientVersion) { base["X-Goog-Drive-Client-Version"] = o.clientVersion; }
		return Object.assign(base, extra || {});
	}

	function url(path, params) {
		const q = encodeQuery(Object.assign({ key: o.apiKey }, params || {}));
		return o.base + path + (q ? "?" + q : "");
	}

	async function getJson(path, params) {
		const u = url(path, params);
		const res = await request("GET", u, headers());
		if (res.status !== 200) {
			throw new Error("Drive " + path + " -> HTTP " + res.status + ": " + String(res.body || "").slice(0, 200));
		}
		return parseJson(res.body);
	}

	// List a folder's children (parent defaults to "root"), or run a raw `q`. Non-trashed by
	// default. Returns { files:[normalized], nextPageToken }.
	async function listFiles(args = {}) {
		const parent = args.parent || (args.q ? undefined : "root");
		const q = args.q
			|| "'" + String(parent).replace(/'/g, "\\'") + "' in parents and trashed=false";
		const data = await getJson("/files", {
			q,
			maxResults: args.pageSize || o.pageSize,
			pageToken: args.pageToken,
			fields: args.fields || o.listFields,
			orderBy: args.orderBy || "folder,title",
			supportsAllDrives: true,
			includeItemsFromAllDrives: true,
		});
		const items = Array.isArray(data.items) ? data.items : [];
		return { files: items.map(normalizeItem), nextPageToken: data.nextPageToken || null };
	}

	// One file's metadata.
	async function getFile(id, args = {}) {
		const data = await getJson("/files/" + encodeURIComponent(id), {
			fields: args.fields || o.fileFields,
			supportsAllDrives: true,
		});
		return normalizeItem(data);
	}

	// Headers for a content download: cookie-authed on the content host (no SAPISIDHASH/key).
	function downloadHeaders() {
		const cookie = cookieHeader(jar);
		if (!cookie) { throw new Error("cookie jar is empty"); }
		return { "Cookie": cookie, "X-Goog-AuthUser": String(o.authUser) };
	}

	// Fetch bytes from a cookie-authed content/export URL, following redirects and passing the
	// large-file virus-scan interstitial by resubmitting its confirm form (once). Returns a Buffer.
	// Carries Set-Cookie across hops: a native-doc export redirects through the per-service login
	// dance (ServiceLogin?service=writely → back), which only terminates if its cookies accumulate.
	async function fetchBytes(startUrl, label) {
		const jm = {};
		for (const c of jar) { jm[c.name] = c.value; }
		if (!Object.keys(jm).length) { throw new Error(label + ": cookie jar is empty"); }
		const cookie = () => Object.entries(jm).map(([k, v]) => k + "=" + v).join("; ");
		let u = startUrl, confirmed = false;
		for (let hop = 0; hop < 12; hop++) {
			const res = await request("GET", u, { "Cookie": cookie(), "X-Goog-AuthUser": String(o.authUser) });
			const h = res.headers || {};
			const sc = h["set-cookie"] || h["Set-Cookie"];
			if (Array.isArray(sc)) { for (const s of sc) { const m = String(s).match(/^([^=]+)=([^;]*)/); if (m) { jm[m[1]] = m[2]; } } }
			if (res.status >= 300 && res.status < 400) {
				const loc = h["location"] || h["Location"];
				if (loc) { u = new URL(loc, u).href; continue; }
			}
			if (res.status !== 200) {
				throw new Error(label + " -> HTTP " + res.status + ": " + String(res.body || "").slice(0, 200));
			}
			const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || "");
			const ct = String(h["content-type"] || h["Content-Type"] || "");
			if (/text\/html/i.test(ct)) {
				// File bytes are never text/html. This is the large-file virus-scan interstitial
				// (resubmit its confirm form, once) or an error page.
				const parsed = !confirmed && parseConfirm(body.toString("utf8"), u);
				if (parsed) {
					const q = encodeQuery(parsed.params);
					u = parsed.action + (q ? "?" + q : ""); confirmed = true; continue;
				}
				throw new Error(label + ": got an HTML page, not file bytes (large-file interstitial without a parseable confirm token, or an error page)");
			}
			return body;
		}
		throw new Error(label + ": too many redirects");
	}

	// Download a BINARY file's bytes from the cookie-authed content host. (Google-native docs have no
	// direct download — use exportFile / fetchContent for those.)
	async function download(id) {
		return fetchBytes(o.downloadBase + "?" + encodeQuery({ id, export: "download", authuser: o.authUser }), "download " + id);
	}

	// Export a Google-native doc (Docs/Sheets/Slides/…) to a concrete format. exportMime defaults to
	// the Office/image format for the doc type. Uses the per-file exportLinks the metadata carries
	// (cookie-authed). Returns { bytes, mimeType, name }.
	async function exportFile(id, exportMime) {
		const item = await getFile(id);
		if (!isNativeDoc(item.mimeType)) { throw new Error("exportFile " + id + ": not a Google-native doc (" + item.mimeType + "); use download"); }
		const mime = exportMime || EXPORT_DEFAULTS[item.mimeType];
		if (!mime) { throw new Error("exportFile " + id + ": no default export format for " + item.mimeType + " — pass exportMime"); }
		const link = item.exportLinks && item.exportLinks[mime];
		if (!link) {
			const avail = item.exportLinks ? Object.keys(item.exportLinks).join(", ") : "(none)";
			throw new Error("exportFile " + id + ": no export link for " + mime + "; available: " + avail);
		}
		const bytes = await fetchBytes(link, "export " + id);
		return { bytes, mimeType: mime, name: item.name };
	}

	// One entry point the connector can use for any item: binary files download, native docs export.
	// Returns { bytes, mimeType, name }. opts.exportMime overrides the export format for native docs.
	async function fetchContent(item, opts = {}) {
		if (!item || !item.id) { throw new Error("fetchContent: item with an id is required"); }
		if (item.isFolder) { throw new Error("fetchContent: " + item.id + " is a folder"); }
		if (isNativeDoc(item.mimeType)) { return exportFile(item.id, opts.exportMime); }
		const bytes = await download(item.id);
		return { bytes, mimeType: item.mimeType || "application/octet-stream", name: item.name };
	}

	return { listFiles, getFile, download, exportFile, fetchContent, headers, downloadHeaders, url,
		auth: () => sapisidAuth(jar, o.origin, now()) };
}

// Fetch a page with the session, following redirects and carrying any Set-Cookie along the way.
// Reaching the Drive page needs this: a fresh drive.google.com 302s through ServiceLogin -> SetOSID
// -> my-drive (the passive service-login dance), each hop setting cookies. Returns the final HTML.
async function fetchPage(url, jar, args = {}) {
	const request = args.request || httpsRequest;
	const maxHops = args.maxHops || 8;
	const jm = {};
	for (const c of jar) { jm[c.name] = c.value; }
	const cookie = () => Object.entries(jm).map(([k, v]) => k + "=" + v).join("; ");
	let cur = url;
	for (let i = 0; i < maxHops; i++) {
		const res = await request("GET", cur, {
			"Cookie": cookie(),
			"User-Agent": args.userAgent || "Mozilla/5.0",
			"Accept": "text/html,application/xhtml+xml",
		});
		const h = res.headers || {};
		const sc = h["set-cookie"] || h["Set-Cookie"];
		if (Array.isArray(sc)) { for (const s of sc) { const m = String(s).match(/^([^=]+)=([^;]*)/); if (m) { jm[m[1]] = m[2]; } } }
		const loc = h["location"] || h["Location"];
		if (res.status >= 300 && res.status < 400 && loc) { cur = new URL(loc, cur).href; continue; }
		return { status: res.status, body: Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "") };
	}
	throw new Error("too many redirects fetching " + url);
}

// Discover what the v2internal calls need from the live Drive page: the browser API key and the
// dated client-version string. Both are embedded in the page. The key: the page carries several
// AIza… keys (for different -pa backends); the Drive one is by far the most frequent (confirmed
// on-device: 15x vs 1–4x), so pick the most common. Returns { apiKey, clientVersion } (either null
// if not found). This is what lets drive-ls.js run with no manual flags.
async function discover(jar, args = {}) {
	const origin = args.origin || DEFAULTS.origin;
	const { body } = await fetchPage(origin + "/drive/my-drive", jar, args);
	const counts = new Map();
	for (const m of body.matchAll(/AIza[0-9A-Za-z_-]{35}/g)) { counts.set(m[0], (counts.get(m[0]) || 0) + 1); }
	let apiKey = null, best = 0;
	for (const [k, n] of counts) { if (n > best) { best = n; apiKey = k; } }
	const cv = body.match(/drive\.web-frontend_[0-9]+\.[0-9]+_p[0-9]+/);
	return { apiKey, clientVersion: cv ? cv[0] : null };
}

// Back-compat convenience: just the key.
async function discoverApiKey(jar, args = {}) {
	return (await discover(jar, args)).apiKey;
}

module.exports = { createDrive, discover, discoverApiKey, fetchPage, normalizeItem, parseJson, encodeQuery, httpsRequest, isNativeDoc, parseConfirm, DEFAULTS, EXPORT_DEFAULTS, FOLDER_MIME };
