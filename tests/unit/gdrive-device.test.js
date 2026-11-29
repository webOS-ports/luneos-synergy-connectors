// node --test tests/unit
// The device-code sign-in of the Google Drive connector (config DEVICE_CODE, the default). Google
// blocks its login in WAM's engine, so the sign-in does not open a window: getAuthorizeUrl asks
// Google's device endpoint for a code to show, the user approves it on another device, and
// pollDeviceAuth polls the token endpoint until it comes back with tokens — an ordinary OAuth grant,
// so the account and its Drive file methods (covered in gdrive.test.js) are unchanged.
//
// The service is started on a stand-in palmbus with a stand-in fetch that records every request,
// exactly as gdrive.test.js does; here DEVICE_CODE is on.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fakePalmbus, fakeFetch, ask } = require("./lib/fakes.js");

const SVC = path.join(__dirname, "../../cloud/google/service/com.palm.service.gdrive");
const service = require(SVC);
const Config = require(path.join(SVC, "config.js")).Config;

const IMAGE_ID = "1000-imageclient.apps.googleusercontent.com";
Config.CLIENT_ID = IMAGE_ID;
// This suite is the device-code path; the others are off.
Config.DEVICE_CODE = true;
Config.COOKIE_SESSION = false;

const DEVICE_URL = "https://oauth2.googleapis.com/device/code";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ABOUT = "https://www.googleapis.com/drive/v3/about?fields=user";

const USER_ID = "999-userclient.apps.googleusercontent.com";
const USER_SECRET = "GOCSPX-devsecret00000000";

const DOCS = { appId: "org.webosports.app.documents 2345" };
const ACCOUNTS = { service: "com.palm.service.accounts" };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-device-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// The device-code endpoint's reply, and an approved token reply.
const DEVICE_OK = () => ({ status: 200, body: { device_code: "DEV-123", user_code: "WXYZ-ABCD",
	verification_url: "https://www.google.com/device", interval: 5, expires_in: 1800 } });
const PENDING = () => ({ status: 428, body: { error: "authorization_pending" } });
const TOKEN_OK = () => ({ status: 200, body: { access_token: "AT", refresh_token: "RT", expires_in: 3599, token_type: "Bearer" } });
const ABOUT_OK = () => ({ status: 200, body: { user: { emailAddress: "u@example.test", displayName: "U Ser" } } });

function start(routes, { clientDir = fs.mkdtempSync(path.join(TMP, "client-")) } = {}) {
	const f = fakeFetch(routes);
	const pb = fakePalmbus({ onCall: (uri) => {
		if (/readCredentials$/.test(uri)) { return { returnValue: true }; }
		if (/writeCredentials$/.test(uri)) { return { returnValue: true }; }
		return { returnValue: false, errorCode: -1, errorText: "Unknown service" };
	} });
	const s = service.start({ palmbus: pb, fetch: f.fetch, idleMs: 0, exit: () => {}, log: { log() {}, error() {} }, clientDir });
	const handle = pb.handles[0];
	return { s, handle, requests: f.requests, clientDir,
		call: (method, payload, caller = DOCS) => ask(handle, method, payload, caller) };
}
const form = (r) => Object.fromEntries(new URLSearchParams(r.body));
const line = (r) => r.method + " " + r.url;

test("the service offers device-code sign-in: pollDeviceAuth is a method, getClientInfo only the tv type", async () => {
	const { handle, call } = start([]);
	assert.ok(handle.methods.map((m) => m.slice(1)).includes("pollDeviceAuth"), "pollDeviceAuth is served");
	const info = await call("getClientInfo", {}, {});
	assert.strictEqual(info.userClient, true);
	assert.deepStrictEqual(info.types.map((t) => [t.name, t.secret, t.redirectUri]), [["tv", true, null]]);
});

test("getAuthorizeUrl starts the device flow: a code to show, not a sign-in URL", async () => {
	const { call, requests } = start([["POST", /device\/code$/, DEVICE_OK]]);
	const r = await call("getAuthorizeUrl", { state: "cloud" }, {});
	assert.strictEqual(r.deviceSignIn, true);
	assert.strictEqual(r.url, undefined, "no sign-in URL in device mode");
	assert.strictEqual(r.userCode, "WXYZ-ABCD");
	assert.strictEqual(r.verificationUrl, "https://www.google.com/device");
	assert.strictEqual(r.interval, 5);
	assert.strictEqual(r.expiresIn, 1800);
	assert.deepStrictEqual(requests.map(line), ["POST " + DEVICE_URL]);
	// The image client's id and the drive scope; no secret on the device-code call.
	assert.deepStrictEqual(form(requests[0]), { client_id: IMAGE_ID, scope: "https://www.googleapis.com/auth/drive" });
});

test("pollDeviceAuth: pending while the user has not approved yet (no account, nothing stored)", async () => {
	const { call, requests } = start([["POST", /device\/code$/, DEVICE_OK], ["POST", /token$/, PENDING]]);
	await call("getAuthorizeUrl", {}, {});
	const r = await call("pollDeviceAuth", {}, {});
	assert.deepStrictEqual(r, { returnValue: true, status: "pending" });
	// The token poll carries the device_code and the RFC 8628 grant.
	assert.deepStrictEqual(form(requests[1]), { client_id: IMAGE_ID,
		grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "DEV-123" });
});

test("pollDeviceAuth: slow_down asks the caller to widen the interval", async () => {
	const { call } = start([["POST", /device\/code$/, DEVICE_OK], ["POST", /token$/, () => ({ status: 428, body: { error: "slow_down" } })]]);
	await call("getAuthorizeUrl", {}, {});
	assert.deepStrictEqual(await call("pollDeviceAuth", {}, {}), { returnValue: true, status: "slow_down" });
});

test("pollDeviceAuth: approval returns the tokens as account credentials, and clears the pending auth", async () => {
	const { call, requests } = start([
		["POST", /device\/code$/, DEVICE_OK],
		["POST", /token$/, PENDING, { once: true }],   // one pending, then approved
		["POST", /token$/, TOKEN_OK],
		["GET", /\/about\?fields=user$/, ABOUT_OK],
	]);
	await call("getAuthorizeUrl", {}, {});
	assert.strictEqual((await call("pollDeviceAuth", {}, {})).status, "pending");
	const t0 = Date.now();
	const r = await call("pollDeviceAuth", {}, {});
	assert.strictEqual(r.status, "ok");
	assert.strictEqual(r.username, "u@example.test");
	assert.strictEqual(r.alias, "U Ser");
	assert.deepStrictEqual(Object.keys(r.credentials.common), ["accessToken", "refreshToken", "expiresAt"]);
	assert.strictEqual(r.credentials.common.accessToken, "AT");
	assert.strictEqual(r.credentials.common.refreshToken, "RT");
	assert.ok(r.credentials.common.expiresAt >= t0 + 3599e3);
	// token poll (pending), token poll (ok), /about for the username — in that order.
	assert.deepStrictEqual(requests.map(line), ["POST " + DEVICE_URL, "POST " + TOKEN_URL, "POST " + TOKEN_URL, "GET " + ABOUT]);
	assert.deepStrictEqual(requests[3].headers, { Authorization: "Bearer AT" });
	// Approved once: a further poll has nothing pending.
	assert.strictEqual((await call("pollDeviceAuth", {}, {})).errorCode, "NO_PENDING_AUTH");
});

test("pollDeviceAuth: a decline and an expiry are reported and stop the flow", async () => {
	for (const [err, status] of [["access_denied", "denied"], ["expired_token", "expired"]]) {
		const { call } = start([["POST", /device\/code$/, DEVICE_OK], ["POST", /token$/, () => ({ status: 400, body: { error: err } })]]);
		await call("getAuthorizeUrl", {}, {});
		const r = await call("pollDeviceAuth", {}, {});
		assert.strictEqual(r.status, status, err);
		assert.strictEqual(r.error, err);
		// Stopped: nothing pending to poll again.
		assert.strictEqual((await call("pollDeviceAuth", {}, {})).errorCode, "NO_PENDING_AUTH", err);
	}
});

test("pollDeviceAuth without a started flow is NO_PENDING_AUTH", async () => {
	const { call, requests } = start([["POST", /token$/, TOKEN_OK]]);
	assert.strictEqual((await call("pollDeviceAuth", {}, {})).errorCode, "NO_PENDING_AUTH");
	assert.strictEqual(requests.length, 0, "no token request without a device_code");
});

test("a user's own TV client: its id and secret are sent, and kept in the account's credentials", async () => {
	const { call, requests } = start([
		["POST", /device\/code$/, DEVICE_OK],
		["POST", /token$/, TOKEN_OK],
		["GET", /\/about\?fields=user$/, ABOUT_OK],
	]);
	const set = await call("setClient", { clientId: USER_ID, clientSecret: USER_SECRET, clientType: "tv" }, {});
	assert.deepStrictEqual([set.configured, set.source, set.clientType], [true, "device", "tv"]);
	await call("getAuthorizeUrl", {}, ACCOUNTS);
	assert.deepStrictEqual(form(requests[0]), { client_id: USER_ID, scope: "https://www.googleapis.com/auth/drive" });
	const r = await call("pollDeviceAuth", {}, ACCOUNTS);
	assert.strictEqual(r.status, "ok");
	// The token poll sends the TV client's id and secret.
	assert.strictEqual(form(requests[1]).client_id, USER_ID);
	assert.strictEqual(form(requests[1]).client_secret, USER_SECRET);
	// The client is kept with the tokens, so a later refresh uses the same one.
	assert.deepStrictEqual([r.credentials.common.clientId, r.credentials.common.clientType, r.credentials.common.clientSecret],
		[USER_ID, "tv", USER_SECRET]);
});

test("a device endpoint that gives no device code is an error", async () => {
	const { call } = start([["POST", /device\/code$/, () => ({ status: 400, body: { error: "invalid_client" } })]]);
	assert.strictEqual((await call("getAuthorizeUrl", {}, {})).errorCode, "OAUTH_DEVICE_FAILED");
});
