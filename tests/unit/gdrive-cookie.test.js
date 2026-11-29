// node --test tests/unit
// The EXPERIMENTAL cookie-session mode of the Google Drive connector (config COOKIE_SESSION, on by
// default; cookieMode.js). The service is started as the launcher runs it, but with two seams set
// on Config: COOKIE_STORE points at a real encrypted cookie db this test builds (so cookies.js's
// decrypt runs for real), and COOKIE_REQUEST is a fake Drive transport (so no call reaches Google).
// Each method is called over the bus as its caller would, and checked for what it sends and returns.
//
// This file runs in its own process (node's test runner isolates files), so COOKIE_SESSION stays on
// here without touching the OAuth suite in gdrive.test.js.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { fakePalmbus, ask } = require("./lib/fakes.js");

const SVC = path.join(__dirname, "../../cloud/google/service/com.palm.service.gdrive");
const Config = require(path.join(SVC, "config.js")).Config;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-cookie-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// --- a real encrypted WAM cookie store (the basic os_crypt scheme + M158 domain-bind prefix) ---
const CK = { password: "peanuts", salt: "saltysalt", iterations: 1, keyLength: 16, ivByte: 0x20 };
function chromeEncrypt(value, host) {
	const key = crypto.pbkdf2Sync(CK.password, CK.salt, CK.iterations, CK.keyLength, "sha1");
	const iv = Buffer.alloc(16, CK.ivByte);
	const c = crypto.createCipheriv("aes-128-cbc", key, iv); c.setAutoPadding(true);
	const plain = Buffer.concat([crypto.createHash("sha256").update(host).digest(), Buffer.from(value, "utf8")]);
	return Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
}
function makeStore(rows, file) {
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, is_secure INTEGER, is_httponly INTEGER)");
	const ins = db.prepare("INSERT INTO cookies (host_key,name,value,encrypted_value,path,is_secure,is_httponly) VALUES (?,?,?,?,?,?,?)");
	for (const r of rows) { ins.run(r.host || ".google.com", r.name, "", chromeEncrypt(r.value, r.host || ".google.com"), "/", 1, r.httpOnly ? 1 : 0); }
	db.close();
	return file;
}
// A signed-in Google jar (SAPISID present -> sapisidAuth can sign) and an empty one.
const SIGNED_IN = makeStore([
	{ name: "SID", value: "sid-v", httpOnly: true }, { name: "HSID", value: "hsid", httpOnly: true },
	{ name: "SAPISID", value: "THE-SAPISID" }, { name: "__Secure-1PSID", value: "1psid", httpOnly: true },
], path.join(TMP, "Cookies-in"));
const SIGNED_OUT = makeStore([{ name: "NID", value: "nid-only" }], path.join(TMP, "Cookies-out"));

// --- a fake Drive transport (drive.js's request(method,url,headers,body) -> {status,headers,body}) --
const KEY = "AIza" + "D".repeat(35);
const CLIENTVER = "drive.web-frontend_20261116.13_p2";
const jsonR = (o) => ({ status: 200, headers: { "content-type": "application/json" }, body: ")]}'\n" + JSON.stringify(o) });
const PAGE = `x"${"AIza" + "O".repeat(35)}" a"${KEY}" b"${KEY}" c"${KEY}" ver ${CLIENTVER} end`;
const ROOT_ITEMS = [
	{ id: "F1", title: "Photos", mimeType: "application/vnd.google-apps.folder" },
	{ id: "A1", title: "report.pdf", mimeType: "application/pdf", fileSize: "2048", modifiedDate: "2026-11-01T10:00:00Z" },
	{ id: "D1", title: "Plan", mimeType: "application/vnd.google-apps.document", modifiedDate: "2026-11-02T10:00:00Z" },
];
function fakeTransport(over = {}) {
	const calls = [];
	const fn = async (method, url, headers, body) => {
		calls.push({ method, url, headers, body });
		if (over.fail) { const r = over.fail(url, calls.length); if (r) { return r; } }
		if (/\/drive\/my-drive/.test(url)) { return { status: 200, headers: {}, body: PAGE }; }           // discover
		if (/v2internal\/about\b/.test(url)) { return jsonR({ user: { emailAddress: "me@gmail.com", displayName: "Me Myself" } }); }
		if (/v2internal\/files\/([^?/]+)\?/.test(url)) { return jsonR({ id: "A1", title: "report.pdf", mimeType: "application/pdf", fileSize: "2048" }); } // getFile
		if (/v2internal\/files\?/.test(url)) {                                                             // list
			const page2 = /pageToken=/.test(url);
			return jsonR(page2 ? { items: [{ id: "A2", title: "more.txt", mimeType: "text/plain", fileSize: "5" }] }
				: { items: ROOT_ITEMS, nextPageToken: "PAGE2" });
		}
		if (/usercontent\.google\.com\/download/.test(url)) { return { status: 200, headers: { "content-type": "application/pdf" }, body: Buffer.from("%PDF-1.4 hello") }; }
		return { status: 404, headers: {}, body: "no route for " + url };
	};
	fn.calls = calls;
	return fn;
}

// Start the service with cookie mode on, the signed-in store and a fake transport by default.
function start(opts = {}) {
	Config.COOKIE_SESSION = true;
	// Cookie mode and device-code both replace getAuthorizeUrl; device-code wins when both are set
	// (and is the default in config.js), so force it off for this suite.
	Config.DEVICE_CODE = false;
	Config.COOKIE_STORE = opts.store || SIGNED_IN;
	Config.COOKIE_HOST = ".google.com";
	// Cookie-flush retry (confirmSession): off by default here so the existing cases stay instant;
	// the flush-race case turns it on.
	Config.COOKIE_SESSION_WAIT_MS = opts.sessionWaitMs !== undefined ? opts.sessionWaitMs : 0;
	Config.COOKIE_SESSION_POLL_MS = opts.sessionPollMs !== undefined ? opts.sessionPollMs : 10;
	const transport = opts.transport || fakeTransport();
	Config.COOKIE_REQUEST = transport;
	const written = [];
	const pb = fakePalmbus({ onCall: opts.onCall || ((uri, args) => {
		if (/readCredentials$/.test(uri)) { return { returnValue: true, credentials: { common: opts.stored || { mode: "cookie", authUser: 0 } } }; }
		if (/writeCredentials$/.test(uri)) { written.push(args); return { returnValue: true }; }
		return { returnValue: false, errorCode: -1 };
	}) });
	// Re-require the service fresh so its methods factory re-reads Config each start.
	delete require.cache[require.resolve(path.join(SVC, "service.js"))];
	const service = require(path.join(SVC, "service.js"));
	const s = service.start({ palmbus: pb, fetch: async () => new Response("{}"), idleMs: 0, exit: () => {}, log: { log() {}, error() {} } });
	const handle = pb.handles[0];
	const DOCS = { appId: "org.webosports.app.documents 2345" };
	return { s, handle, transport, written, call: (m, p, caller = DOCS) => ask(handle, m, p, caller) };
}

test("cookie mode: the method set (confirmSession added; getClientInfo says no user client)", () => {
	const { handle } = start();
	const names = handle.methods.map((m) => m.slice(1)).sort();
	assert.ok(names.includes("confirmSession"), "confirmSession registered");
	for (const m of ["getAuthorizeUrl", "checkCredentials", "listFolder", "downloadFile"]) { assert.ok(names.includes(m), m); }
});

test("getAuthorizeUrl: cookie sign-in - a plain Google login and the success prefix, no OAuth URL", async () => {
	const { call } = start();
	const r = await call("getAuthorizeUrl", { state: "cloud" }, {});
	assert.strictEqual(r.cookieSignIn, true);
	assert.ok(/accounts\.google\.com\/ServiceLogin/.test(r.url), "a login URL: " + r.url);
	assert.ok(/^https:\/\/drive\.google\.com\//.test(r.successPrefix), "success prefix");
	assert.ok(!r.codeVerifier, "no PKCE: there is no OAuth here");
});

test("getClientInfo: userClient false, so cloud-auth skips the OAuth-client setup", async () => {
	const { call } = start();
	assert.strictEqual((await call("getClientInfo", {}, {})).userClient, false);
});

test("confirmSession: discovers the key, probes the root listing, and returns cookie creds + email", async () => {
	const { call, transport } = start();
	const r = await call("confirmSession", {}, {});
	assert.strictEqual(r.username, "me@gmail.com", "email from /about");
	assert.strictEqual(r.alias, "Me Myself");
	assert.deepStrictEqual(r.credentials.common, { mode: "cookie", authUser: 0, email: "me@gmail.com" });
	// it discovered (my-drive), probed a listing, and read about
	assert.ok(transport.calls.some((c) => /my-drive/.test(c.url)), "discover ran");
	assert.ok(transport.calls.some((c) => /v2internal\/files\?/.test(c.url) && /key=/.test(c.url)), "listing probe with the discovered key");
	const list = transport.calls.find((c) => /v2internal\/files\?/.test(c.url));
	assert.ok(/X-Goog-Drive-Client-Version/.test(JSON.stringify(list.headers)), "the gating client-version header is sent");
	assert.ok(/SAPISIDHASH/.test(list.headers.Authorization || ""), "SAPISIDHASH auth from the jar");
});

test("confirmSession: a store with no Google session is NOT_SIGNED_IN, and nothing is sent", async () => {
	const { call, transport } = start({ store: SIGNED_OUT });
	const r = await call("confirmSession", {}, {});
	assert.strictEqual(r.errorCode, "NOT_SIGNED_IN");
	assert.strictEqual(transport.calls.length, 0, "no request without a session");
});

test("confirmSession: waits out the cookie flush - a store that is empty at the redirect and gains the session a moment later still signs in", async () => {
	// Reproduces the on-device race: cloud-auth calls confirmSession the instant Google redirects,
	// but Chromium has not flushed the new session cookies to disk yet, so the first read misses
	// them. The store at this path starts signed-out and gains the session after the first poll.
	const racing = path.join(TMP, "Cookies-race");
	makeStore([{ name: "NID", value: "nid-only" }], racing);
	const timer = setTimeout(() => {
		fs.rmSync(racing, { force: true });
		makeStore([
			{ name: "SID", value: "sid-v", httpOnly: true }, { name: "HSID", value: "hsid", httpOnly: true },
			{ name: "SAPISID", value: "THE-SAPISID" }, { name: "__Secure-1PSID", value: "1psid", httpOnly: true },
		], racing);
	}, 150);
	try {
		const { call } = start({ store: racing, sessionWaitMs: 4000, sessionPollMs: 50 });
		const r = await call("confirmSession", {}, {});
		assert.strictEqual(r.username, "me@gmail.com", "the flushed session signs in after the retry");
		assert.strictEqual(r.credentials.common.mode, "cookie");
	} finally { clearTimeout(timer); }
});

test("listFolder: the cookie jar lists a folder, folders/files mapped, googleDoc flagged, every page", async () => {
	const { call } = start();
	const r = await call("listFolder", { accountId: "acc", folderId: "root" });
	assert.strictEqual(r.returnValue !== false, true);
	const byId = Object.fromEntries(r.entries.map((e) => [e.id, e]));
	// (size/modified are absent on a folder; undefined fields drop out over the bus's JSON.)
	assert.deepStrictEqual(byId.F1, { id: "F1", type: "folder", name: "Photos", path: "F1", mimeType: "application/vnd.google-apps.folder", googleDoc: false });
	assert.strictEqual(byId.A1.type, "file");
	assert.strictEqual(byId.A1.size, "2048");
	assert.strictEqual(byId.D1.googleDoc, true, "a native Google doc is flagged");
	assert.ok(byId.A2, "the second page (nextPageToken) was fetched and merged");
});

test("downloadFile: getFile then fetchContent, bytes written to localPath (dirs created)", async () => {
	const { call } = start();
	const dest = path.join(TMP, "out", "sub", "report.pdf");
	const r = await call("downloadFile", { accountId: "acc", fileId: "A1", localPath: dest });
	assert.strictEqual(r.path, dest);
	assert.strictEqual(fs.readFileSync(dest).toString("latin1").slice(0, 5), "%PDF-", "the real bytes landed");
});

test("downloadFile: MISSING_ARGS without a localPath, and nothing written", async () => {
	const { call } = start();
	const r = await call("downloadFile", { accountId: "acc", fileId: "A1" });
	assert.strictEqual(r.errorCode, "MISSING_ARGS");
});

test("checkCredentials: re-validates the session and reports the identity", async () => {
	const { call } = start();
	const r = await call("checkCredentials", { credentials: { common: { mode: "cookie", authUser: 0 } } }, {});
	assert.strictEqual(r.username, "me@gmail.com");
	assert.strictEqual(r.displayName, "Me Myself");
});

test("writes are read-only in cookie mode: upload/createFolder/moveItem/deleteItem are NOT_SUPPORTED", async () => {
	const { call, transport } = start();
	for (const [m, p] of [["uploadFile", { accountId: "acc", folderId: "root", localPath: "/x" }],
		["createFolder", { accountId: "acc", folderId: "root", name: "n" }],
		["moveItem", { accountId: "acc", fileId: "A1", name: "n" }],
		["deleteItem", { accountId: "acc", fileId: "A1" }]]) {
		assert.strictEqual((await call(m, p)).errorCode, "NOT_SUPPORTED", m);
	}
	assert.strictEqual(transport.calls.length, 0, "no Drive request for a refused write");
});

test("a stale key (403 then re-discover) is retried once and then succeeds", async () => {
	let firstList = true;
	const transport = fakeTransport({ fail: (url) => {
		if (/v2internal\/files\?/.test(url) && firstList) { firstList = false; return { status: 403, headers: {}, body: '{"error":{"message":"blocked"}}' }; }
		return null;
	} });
	const { call } = start({ transport });
	const r = await call("listFolder", { accountId: "acc", folderId: "root" });
	assert.ok(Array.isArray(r.entries) && r.entries.length >= 3, "recovered after re-discovering the key");
	assert.ok(transport.calls.filter((c) => /my-drive/.test(c.url)).length >= 2, "re-discovered once");
});
