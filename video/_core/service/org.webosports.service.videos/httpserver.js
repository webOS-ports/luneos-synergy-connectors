/* httpserver.js - a small, scoped HTTP file server for casting a local file to a TV.
 *
 *   const fileServer = createFileServer();
 *   const { token } = await fileServer.publish("/media/internal/Movies/film.mkv", { mime });
 *   const url = fileServer.url(token, lanIp);   // http://<lan-ip>:<port>/cast/<token>
 *   ...  fileServer.release(token);             // when the cast is over
 *
 * The TV, not localhost, connects here, so the server listens on every interface (0.0.0.0) and the
 * URL carries the device's LAN address, which the caller picks. It serves ONLY the files that were
 * published, each behind an unguessable token mapped to one absolute path: it never takes a path
 * from the URL and never lists or walks a directory, so a request on the network cannot reach
 * anything but the one file that was shared for the cast. HTTP Range and HEAD are answered, because
 * TVs seek by asking for byte ranges and probe with HEAD first. The server starts on the first
 * publish and, with nothing published, closes itself after an idle time.
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const crypto = require("node:crypto");
const nodePath = require("node:path");

// Content types for what a TV might be handed. A guess only; the renderer decides what it can play.
const MIME = {
	".mp4": "video/mp4", ".m4v": "video/mp4", ".mkv": "video/x-matroska", ".webm": "video/webm",
	".avi": "video/x-msvideo", ".mov": "video/quicktime", ".ts": "video/mp2t", ".m2ts": "video/mp2t",
	".mpg": "video/mpeg", ".mpeg": "video/mpeg", ".ogv": "video/ogg", ".3gp": "video/3gpp",
	".wmv": "video/x-ms-wmv", ".flv": "video/x-flv", ".m2v": "video/mpeg",
	".srt": "application/x-subrip", ".vtt": "text/vtt", ".ssa": "text/x-ssa", ".ass": "text/x-ssa",
};
const TOKEN_RE = /^[a-f0-9]{32}$/;
const IDLE_MS = 5 * 60000;
// The fixed TCP port the cast file server listens on, so LuneOS's firewall (INPUT DROP) can let the
// TV reach it with one rule, as it does for the SSDP reply port. A random port could never be
// covered by a static rule. Next to the SSDP reply port (41900, udp) on purpose.
const CAST_PORT = 41901;

function mimeFor(p, fallback) {
	const ext = nodePath.extname(String(p || "")).toLowerCase();
	return MIME[ext] || fallback || "application/octet-stream";
}

/* "bytes=START-END" over a file of `size` bytes. -> { start, end } (both inclusive) for a range to
 * send, null for the whole file (no or unusable header, as the spec says to ignore), or
 * "unsatisfiable" when a range is asked for but lies outside the file. Only a single range is
 * handled; a multi-range header falls back to the whole file. */
function parseRange(header, size) {
	if (!header || typeof header !== "string") { return null; }
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === "" && m[2] === "")) { return null; }
	let start, end;
	if (m[1] === "") {
		// "-N": the last N bytes.
		const n = parseInt(m[2], 10);
		if (!n) { return "unsatisfiable"; }
		start = Math.max(0, size - n);
		end = size - 1;
	} else {
		start = parseInt(m[1], 10);
		end = m[2] === "" ? size - 1 : parseInt(m[2], 10);
	}
	if (!isFinite(start) || !isFinite(end) || start > end || start >= size) { return "unsatisfiable"; }
	if (end >= size) { end = size - 1; }
	return { start, end };
}

function createFileServer({ log = console, listenHost = "0.0.0.0", listenPort = 0, createServer, now = Date.now,
	idleMs = IDLE_MS, mkReadStream = (p, o) => fs.createReadStream(p, o), stat = fs.promises.stat } = {}) {
	const make = createServer || ((h) => http.createServer(h));
	const files = new Map();   // token -> { path, mime }
	let server = null, port = 0, starting = null, idleTimer = null, lastAt = now();

	function armIdle() {
		if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
		if (files.size > 0 || !server || !idleMs) { return; }
		idleTimer = setTimeout(() => { idleTimer = null; if (files.size === 0) { close(); } }, idleMs);
		if (idleTimer.unref) { idleTimer.unref(); }
	}

	async function handle(req, res) {
		lastAt = now();
		try {
			if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
			let pathname = "/";
			try { pathname = decodeURIComponent(new URL(req.url, "http://host").pathname); } catch (e) { pathname = ""; }
			const m = /^\/cast\/([^/]+)$/.exec(pathname);
			const entry = m && TOKEN_RE.test(m[1]) ? files.get(m[1]) : null;
			if (!entry) { res.writeHead(404).end(); return; }
			let info;
			try { info = await stat(entry.path); }
			catch (e) { log.error("cast-http: " + entry.path + ": " + ((e && e.code) || e)); res.writeHead(404).end(); return; }
			if (!info.isFile()) { res.writeHead(404).end(); return; }
			const size = info.size;
			const range = parseRange(req.headers.range, size);
			const head = { "Content-Type": entry.mime, "Accept-Ranges": "bytes" };
			if (range === "unsatisfiable") {
				res.writeHead(416, Object.assign(head, { "Content-Range": "bytes */" + size })).end();
				return;
			}
			const start = range ? range.start : 0;
			const end = range ? range.end : size - 1;
			const length = size === 0 ? 0 : end - start + 1;
			head["Content-Length"] = String(length);
			if (range) { head["Content-Range"] = "bytes " + start + "-" + end + "/" + size; }
			res.writeHead(range ? 206 : 200, head);
			if (req.method === "HEAD" || size === 0) { res.end(); return; }
			const stream = mkReadStream(entry.path, { start, end });
			stream.on("error", (e) => { log.error("cast-http: read " + entry.path + ": " + ((e && e.message) || e)); res.destroy(); });
			res.on("close", () => stream.destroy());
			stream.pipe(res);
		} catch (e) {
			log.error("cast-http: " + ((e && e.stack) || e));
			try { res.writeHead(500).end(); } catch (e2) { /* already sent */ }
		}
	}

	// Listen on `p` (0 = any port). -> the server, or rejects with the listen error.
	function listenOn(p) {
		return new Promise((resolve, reject) => {
			const s = make(handle);
			const onErr = (e) => { s.removeListener("error", onErr); reject(e); };
			s.on("error", onErr);
			s.listen(p, listenHost, () => {
				s.removeListener("error", onErr);
				s.on("error", (e) => log.error("cast-http: server: " + ((e && e.message) || e)));
				resolve(s);
			});
		});
	}

	function ensureStarted() {
		if (server) { return Promise.resolve(); }
		if (starting) { return starting; }
		starting = (async () => {
			let s;
			try {
				s = await listenOn(listenPort);
			} catch (e) {
				// The fixed port is taken (another instance, or TIME_WAIT): fall back to any port so
				// casting still works where the firewall is open, and say the rule will not cover it.
				if (listenPort !== 0 && e && e.code === "EADDRINUSE") {
					log.error("cast-http: port " + listenPort + " is taken, using any port (the firewall rule will not cover it)");
					s = await listenOn(0);
				} else { throw e; }
			}
			server = s;
			port = s.address().port;
			log.log("cast-http: serving on " + listenHost + ":" + port);
		})().finally(() => { starting = null; });
		return starting;
	}

	function close() {
		if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
		const s = server;
		server = null; port = 0;
		if (s) { try { s.close(); } catch (e) { /* already closing */ } }
	}

	return {
		// Serve `absPath` (an absolute file path) behind a fresh token; `mime` overrides the guess
		// from the name. Starts the server if it is not up. -> { token, path, mime }.
		async publish(absPath, { mime } = {}) {
			if (typeof absPath !== "string" || absPath[0] !== "/") {
				throw new Error("cast-http: a published file needs an absolute path");
			}
			await ensureStarted();
			const token = crypto.randomBytes(16).toString("hex");
			const entry = { path: absPath, mime: mime || mimeFor(absPath) };
			files.set(token, entry);
			if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
			return { token, path: entry.path, mime: entry.mime };
		},

		// The URL a renderer at `host`'s network fetches a published token from.
		url(token, host) {
			return "http://" + host + ":" + port + "/cast/" + token;
		},

		// Stop serving a token; the server closes itself once nothing is left and an idle time has
		// passed (or close() is called).
		release(token) {
			if (files.delete(token)) { armIdle(); }
		},

		address() { return server ? { host: listenHost, port } : null; },
		get count() { return files.size; },
		close,
	};
}

module.exports = { createFileServer, parseRange, mimeFor, IDLE_MS, CAST_PORT };
