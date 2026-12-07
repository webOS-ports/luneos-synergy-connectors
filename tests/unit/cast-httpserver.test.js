// node --test tests/unit
// The cast file server (video/_core/service/.../httpserver.js): a real HTTP server on the loopback
// with one published file, asked for it whole, by range and by HEAD, and for things it must refuse.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SVC = path.join(__dirname, "../../video/_core/service/org.webosports.service.videos");
const { createFileServer, parseRange, mimeFor, CAST_PORT } = require(path.join(SVC, "httpserver.js"));

// GET/HEAD 127.0.0.1:port, -> { status, headers, body (Buffer) }.
function req(port, p, { method = "GET", headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const r = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
		});
		r.on("error", reject);
		r.end();
	});
}

const BODY = Buffer.from("0123456789ABCDEF-the-cast-body");

test("parseRange reads single ranges and refuses the rest", () => {
	assert.deepEqual(parseRange("bytes=0-3", 30), { start: 0, end: 3 });
	assert.deepEqual(parseRange("bytes=10-", 30), { start: 10, end: 29 });
	assert.deepEqual(parseRange("bytes=-4", 30), { start: 26, end: 29 });
	assert.deepEqual(parseRange("bytes=5-1000", 30), { start: 5, end: 29 }, "clamped to the file");
	assert.equal(parseRange("bytes=40-50", 30), "unsatisfiable");
	assert.equal(parseRange("bytes=-0", 30), "unsatisfiable");
	assert.equal(parseRange(undefined, 30), null, "no header: the whole file");
	assert.equal(parseRange("bytes=0-1,5-6", 30), null, "multi-range: the whole file");
});

test("mimeFor guesses video and subtitle types from the name", () => {
	assert.equal(mimeFor("/a/b/film.mkv"), "video/x-matroska");
	assert.equal(mimeFor("/a/b/clip.MP4"), "video/mp4");
	assert.equal(mimeFor("/a/b/subs.srt"), "application/x-subrip");
	assert.equal(mimeFor("/a/b/thing.xyz", "video/mp4"), "video/mp4", "the fallback");
});

test("serves a published file, by range and by HEAD, and refuses the rest", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-http-"));
	const file = path.join(dir, "film.mkv");
	fs.writeFileSync(file, BODY);
	const fileServer = createFileServer({ log: { log() {}, error() {} }, idleMs: 0 });
	try {
		const { token } = await fileServer.publish(file);
		const port = fileServer.address().port;
		assert.ok(port > 0);
		assert.match(fileServer.url(token, "192.168.1.5"), /^http:\/\/192\.168\.1\.5:\d+\/cast\/[a-f0-9]{32}$/);

		const whole = await req(port, "/cast/" + token);
		assert.equal(whole.status, 200);
		assert.equal(whole.headers["content-type"], "video/x-matroska");
		assert.equal(whole.headers["accept-ranges"], "bytes");
		assert.equal(whole.headers["content-length"], String(BODY.length));
		assert.deepEqual(whole.body, BODY);

		const part = await req(port, "/cast/" + token, { headers: { Range: "bytes=4-9" } });
		assert.equal(part.status, 206);
		assert.equal(part.headers["content-range"], "bytes 4-9/" + BODY.length);
		assert.equal(part.headers["content-length"], "6");
		assert.deepEqual(part.body, BODY.subarray(4, 10));

		const head = await req(port, "/cast/" + token, { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.headers["content-length"], String(BODY.length));
		assert.equal(head.body.length, 0, "HEAD sends no body");

		const bad = await req(port, "/cast/" + token, { headers: { Range: "bytes=999-1000" } });
		assert.equal(bad.status, 416);
		assert.equal(bad.headers["content-range"], "bytes */" + BODY.length);

		assert.equal((await req(port, "/cast/deadbeef")).status, 404, "a token that is not the shape");
		assert.equal((await req(port, "/cast/" + "f".repeat(32))).status, 404, "an unknown token");
		assert.equal((await req(port, "/cast/" + token, { method: "DELETE" })).status, 405);
		assert.equal((await req(port, "/etc/passwd")).status, 404, "no path from the URL");

		fileServer.release(token);
		assert.equal((await req(port, "/cast/" + token)).status, 404, "released: gone");
		assert.equal(fileServer.count, 0);
	} finally {
		fileServer.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("it listens on the fixed port, and falls back to any port when it is taken", async () => {
	const quiet = { log() {}, error() {} };
	const first = createFileServer({ log: quiet, listenPort: CAST_PORT, idleMs: 0 });
	const second = createFileServer({ log: quiet, listenPort: CAST_PORT, idleMs: 0 });
	try {
		await first.publish("/no/such.mp4");
		assert.equal(first.address().port, CAST_PORT, "the first takes the fixed port");
		await second.publish("/no/such.mp4");
		assert.notEqual(second.address().port, CAST_PORT, "the second falls back to another port");
		assert.ok(second.address().port > 0);
	} finally {
		first.close();
		second.close();
	}
});

test("a missing file is a 404, not a crash", async () => {
	const fileServer = createFileServer({ log: { log() {}, error() {} }, idleMs: 0 });
	try {
		const { token } = await fileServer.publish("/no/such/file.mp4");
		const r = await req(fileServer.address().port, "/cast/" + token);
		assert.equal(r.status, 404);
	} finally {
		fileServer.close();
	}
});
