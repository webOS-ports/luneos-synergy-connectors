// node --test tests/unit
// The generic cloud sign-in card (cloud/_core/apps/com.palm.app.cloud-auth): oauthWindow.js, then
// cloudAuth.js, as depends.js orders them, in a sandbox with a stand-in enyo and window (no
// NPAPI plugin: LuneOS). Covers the user's own OAuth client (Google Drive): the card asks for
// one while the service has none, keeps it with setClient, signs in through it, and watches an
// iOS client's com.googleusercontent.apps.<id>:/oauthredirect as a pattern WAM can take.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP = path.join(__dirname, "../../cloud/_core/apps/com.palm.app.cloud-auth");
const Config = require(path.join(__dirname, "../../cloud/google/service/com.palm.service.gdrive/config.js")).Config;

const USER_ID = "424242-usersown0client.apps.googleusercontent.com";

function control(name) {
	const c = { name, showing: undefined, content: undefined, caption: undefined, value: "", hint: undefined,
		disabled: undefined, created: [], hidden: undefined };
	c.setShowing = (v) => { c.showing = v; };
	c.show = () => { c.showing = true; };
	c.hide = () => { c.showing = false; };
	c.setContent = (v) => { c.content = v; };
	c.setCaption = (v) => { c.caption = v; };
	c.setDisabled = (v) => { c.disabled = v; };
	c.setValue = (v) => { c.value = v; };
	c.getValue = () => c.value;
	c.setHint = (v) => { c.hint = v; };
	c.setSrc = () => {};
	c.render = () => {};
	c.applyStyle = () => {};
	c.createComponent = (spec) => { c.created.push(spec); return spec; };
	return c;
}

const NAMES = ["headerIcon", "title", "status", "clientSetup", "setupSteps", "setupAfter", "clientTypeButton", "clientId",
	"secretGroup", "clientSecret", "errorBox", "errorMessage", "changeClientButton", "entryView", "oauthBox", "oauthStatus",
	"oauthProgress", "signInButton"];

// The card, created as Accounts creates it for a template. svc.call answers from `answers`
// ({ method: reply | (args) => reply }); a reply with returnValue false goes to onFailure.
function load({ template = { templateId: "com.palm.gdrive", loc_name: "Google Drive",
	validator: { address: "palm://com.palm.service.gdrive/exchangeCode" } }, answers = {} } = {}) {
	const opened = [], popups = [], listeners = {}, calls = [];
	const win = {
		navigator: { mimeTypes: {} },
		open(url, name, features) {
			const p = { closed: false, location: { href: url }, close() { p.closed = true; } };
			opened.push({ url, name, features: features || "" });
			popups.push(p);
			return p;
		},
		addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
		removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
		setInterval() { return 1; },
		clearInterval() {},
		// The card defers its exchange out of the navigation event: run it at once here.
		setTimeout(fn, ms) { if (ms === 0) { fn(); } return 1; },
		clearTimeout() {},
	};
	let proto = null;
	const enyo = {
		kind(def) { if (def.name === "CloudAuth") { proto = def; } },
		bind: (self, fn) => fn.bind(self),
		log() {},
		windowParams: { template },
		BasicWebView: { prototype: { create() {} } },
	};
	win.window = win;
	win.enyo = enyo;
	win.console = { log() {} };
	vm.createContext(win);
	for (const f of ["source/oauthWindow.js", "source/cloudAuth.js"]) {
		vm.runInContext(fs.readFileSync(path.join(APP, f), "utf8"), win, { filename: f });
	}
	const card = Object.create(proto);
	card.inherited = () => {};
	card.log = () => {};
	card.$ = {};
	for (const n of NAMES) { card.$[n] = control(n); }
	card.$.xresult = { sent: [], sendResult(r) { this.sent.push(r); } };
	card.$.svc = {
		setService(u) { this.service = u; },
		call(args, opts) {
			// As plain objects of this realm (the card makes them in the sandbox's).
			calls.push({ method: opts.method, args: JSON.parse(JSON.stringify(args)) });
			const a = answers[opts.method];
			const r = typeof a === "function" ? a(args) : a;
			if (r === undefined) { return; }
			const ok = r.returnValue !== false;
			card[ok ? opts.onSuccess : opts.onFailure](card.$.svc, r);
		},
	};
	const fire = (state, url) => (listeners.webOSOAuthWindow || []).slice().forEach((fn) => fn({ detail: { state, url } }));
	card.create();
	return { card, opened, popups, calls, fire };
}

// What the service answers for getClientInfo, from the real config.js. The service offers only the
// client types that fit the sign-in mode (commands.js getClientInfo), so mirror that filter: these
// tests are the loopback client-setup/OAuth-window UI, so they run with the device-code mode off and
// see the "desktop"/"ios" types. The device-code UI has its own block below.
Config.DEVICE_CODE = false;
function info(over) {
	const U = Config.USER_CLIENT;
	const names = Object.keys(U.types).filter((n) => (n === "tv") === !!Config.DEVICE_CODE);
	return Object.assign({ returnValue: true, userClient: true, configured: false, source: null, clientId: null,
		clientType: null, redirectUri: null, setup: U.setup,
		types: names.map((n) => ({ name: n, label: U.types[n].label, secret: U.types[n].secret,
			redirectUri: U.types[n].fixedRedirectUri || null })) }, over);
}
const saved = (args) => info({ configured: true, source: "device", clientId: args.clientId.trim(), clientType: args.clientType });

test("depends.js loads oauthWindow.js before cloudAuth.js", () => {
	const d = fs.readFileSync(path.join(APP, "depends.js"), "utf8");
	assert.ok(d.indexOf("source/oauthWindow.js") >= 0 && d.indexOf("source/oauthWindow.js") < d.indexOf("source/cloudAuth.js"));
});

test("a service without getClientInfo (every other connector): the card is as it was", () => {
	const { card, calls } = load({ answers: { getClientInfo: { returnValue: false, errorCode: -1, errorText: "Unknown method" } } });
	assert.deepStrictEqual(calls.map((c) => c.method), ["getClientInfo"]);
	assert.notStrictEqual(card.$.clientSetup.showing, true);
	assert.notStrictEqual(card.$.changeClientButton.showing, true);
	assert.strictEqual(card.$.xresult.sent.length, 0, "a failed getClientInfo does not end the sign-in");
	assert.strictEqual(card._setupMode, undefined);
});

test("no client yet: the steps, one console button each, and fields for a Desktop client's id and secret", () => {
	const { card } = load({ answers: { getClientInfo: info() } });
	assert.strictEqual(card.$.clientSetup.showing, true);
	assert.strictEqual(card.$.signInButton.caption, "Save and Sign In");
	const steps = Config.USER_CLIENT.setup.steps;
	const buttons = card.$.setupSteps.created.filter((c) => c.kind === "Button");
	assert.deepStrictEqual(buttons.map((b) => [b.caption, b.stepIndex]), steps.map((s, i) => [s.button, i]));
	assert.match(card.$.status.content, /100 people/);
	assert.strictEqual(card.$.secretGroup.showing, true);
	assert.strictEqual(card.$.clientTypeButton.caption, "My client is iOS (no secret) instead");
	assert.strictEqual(card.$.clientId.hint, Config.USER_CLIENT.setup.idHint);
});

test("Save and Sign In: setClient with what was pasted, trimmed, then the sign-in through it", () => {
	const { card, calls, opened } = load({ answers: {
		getClientInfo: info(),
		setClient: saved,
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=" + USER_ID +
			"&redirect_uri=http%3A%2F%2Flocalhost%2Fgdrive%2Foauth2callback", codeVerifier: "V", clientId: USER_ID,
			redirectUri: "http://localhost/gdrive/oauth2callback" },
	} });
	card.$.clientId.setValue("  " + USER_ID + "\n");
	card.$.clientSecret.setValue(" GOCSPX-abc ");
	card.performSignIn();
	assert.deepStrictEqual(calls.map((c) => c.method), ["getClientInfo", "setClient", "getAuthorizeUrl"]);
	assert.deepStrictEqual(calls[1].args, { clientId: USER_ID, clientType: "desktop", clientSecret: "GOCSPX-abc" });
	assert.strictEqual(card.$.clientSetup.showing, false);
	assert.strictEqual(card.$.clientSecret.value, "", "the secret is not left in the field");
	assert.strictEqual(card.$.signInButton.caption, "Sign In");
	// The sign-in window watches the loopback redirect as a prefix, as for every http one.
	assert.strictEqual(opened.length, 1);
	assert.match(opened[0].features, /"redirectPrefix":"http:\/\/localhost\/gdrive\/oauth2callback"/);
	assert.doesNotMatch(opened[0].features, /redirectPattern/);
});

test("the code goes to exchangeCode with the client it was got through", () => {
	const { card, calls, fire } = load({ answers: {
		getClientInfo: info({ configured: true, source: "device", clientId: USER_ID, clientType: "desktop" }),
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/x?redirect_uri=http%3A%2F%2Flocalhost%2Fgdrive%2Foauth2callback",
			codeVerifier: "V", clientId: USER_ID, redirectUri: "http://localhost/gdrive/oauth2callback" },
		exchangeCode: { returnValue: true, username: "u@example.test", credentials: { common: { accessToken: "AT" } } },
	} });
	assert.notStrictEqual(card.$.clientSetup.showing, true, "a client set: straight to Sign In");
	assert.strictEqual(card.$.changeClientButton.showing, true);
	assert.match(card.$.status.content, /424242-usersown0\u2026/);
	card.performSignIn();
	fire("watching");
	fire("redirect", "http://localhost/gdrive/oauth2callback?state=gdrive&code=THE-CODE&scope=x");
	const ex = calls.find((c) => c.method === "exchangeCode");
	assert.deepStrictEqual(ex.args, { code: "THE-CODE", codeVerifier: "V", clientId: USER_ID });
	assert.strictEqual(card.$.xresult.sent[0].username, "u@example.test");
});

test("an iOS client: no secret asked, and its own-scheme redirect is watched as a pattern", () => {
	const IOS = "777-iosclient.apps.googleusercontent.com";
	const redirect = "com.googleusercontent.apps.777-iosclient:/oauthredirect";
	const { card, calls, opened, fire } = load({ answers: {
		getClientInfo: info(),
		setClient: saved,
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/x?redirect_uri=" + encodeURIComponent(redirect),
			codeVerifier: "V", clientId: IOS, redirectUri: redirect },
		exchangeCode: { returnValue: true, username: "u", credentials: { common: {} } },
	} });
	card.toggleClientType();
	assert.strictEqual(card.$.secretGroup.showing, false);
	assert.strictEqual(card.$.clientTypeButton.caption, "My client is Desktop app instead");
	card.$.clientId.setValue(IOS);
	card.performSignIn();
	assert.deepStrictEqual(calls[1].args, { clientId: IOS, clientType: "ios" });
	const attrs = JSON.parse(opened[0].features.replace(/^attributes=/, ""));
	assert.deepStrictEqual(attrs, { redirectPattern: "com[.]googleusercontent[.]apps[.]777-iosclient:/oauthredirect" });
	// The pattern is one WAM can take from the window features, and matches the redirect.
	assert.ok(!/[,=\s]/.test(attrs.redirectPattern));
	assert.match(redirect + "?code=C", new RegExp("^(?:" + attrs.redirectPattern + ")"));
	assert.doesNotMatch("com.googleusercontent.apps.777-iosclientX:/oauthredirect", new RegExp("^(?:" + attrs.redirectPattern + ")$"));
	fire("watching");
	fire("redirect", redirect + "?state=gdrive&code=IOS-CODE");
	assert.strictEqual(calls.find((c) => c.method === "exchangeCode").args.code, "IOS-CODE");
});

test("console buttons: a Desktop client's page is left open (its secret shows once there), an iOS client's is caught", () => {
	const { card, opened, calls, fire } = load({ answers: { getClientInfo: info(), setClient: saved,
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/x", codeVerifier: "V" } } });
	const steps = Config.USER_CLIENT.setup.steps;
	const last = steps.length - 1;
	card.openStep({ stepIndex: 0 });
	card.openStep({ stepIndex: last });
	assert.deepStrictEqual(opened.map((o) => [o.url, o.features]), [[steps[0].url, ""], [steps[last].url, ""]]);

	card.toggleClientType();   // iOS
	card.openStep({ stepIndex: last });
	assert.match(opened[2].features, /"redirectPattern":"https:\/\/console\[\.\]cloud/);
	fire("watching");
	fire("redirect", "https://console.cloud.google.com/auth/clients/777-iosclient.apps.googleusercontent.com?project=p-1");
	assert.strictEqual(card.$.clientId.value, "777-iosclient.apps.googleusercontent.com");
	assert.deepStrictEqual(calls.filter((c) => c.method === "setClient").map((c) => c.args),
		[{ clientId: "777-iosclient.apps.googleusercontent.com", clientType: "ios" }]);
});

test("setClient refusing: the reason, and the card stays on the setup", () => {
	const { card } = load({ answers: { getClientInfo: info(),
		setClient: { returnValue: false, errorCode: "BAD_CLIENT_SECRET", errorText: "a client of this type needs its secret" } } });
	card.$.clientId.setValue(USER_ID);
	card.performSignIn();
	assert.strictEqual(card.$.errorBox.showing, true);
	assert.match(card.$.errorMessage.content, /secret/);
	assert.strictEqual(card.$.clientSetup.showing, true);
	assert.strictEqual(card.$.signInButton.disabled, false);
	assert.strictEqual(card.$.xresult.sent.length, 0);
});

test("the token exchange failing with the user's client: the card stays with the reason, the sign-in can be tried again", () => {
	const { card, fire } = load({ answers: {
		getClientInfo: info({ configured: true, source: "device", clientId: USER_ID, clientType: "desktop" }),
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/x?redirect_uri=http%3A%2F%2Flocalhost%2Fgdrive%2Foauth2callback",
			codeVerifier: "V", clientId: USER_ID, redirectUri: "http://localhost/gdrive/oauth2callback" },
		exchangeCode: { returnValue: false, errorCode: "OAUTH_TOKEN_FAILED", errorText: "token endpoint answered HTTP 401 (invalid_client)" },
	} });
	card.performSignIn();
	fire("watching");
	fire("redirect", "http://localhost/gdrive/oauth2callback?code=C");
	assert.strictEqual(card.$.xresult.sent.length, 0);
	assert.match(card.$.errorMessage.content, /invalid_client/);
	assert.strictEqual(card.$.signInButton.disabled, false);
});

test("a window closed by hand: the reason, with where to look for a user's client", () => {
	const { card, fire } = load({ answers: {
		getClientInfo: info({ configured: true, source: "device", clientId: USER_ID, clientType: "desktop" }),
		getAuthorizeUrl: { returnValue: true, url: "https://accounts.google.com/x", codeVerifier: "V", clientId: USER_ID,
			redirectUri: "http://localhost/gdrive/oauth2callback" },
	} });
	card.performSignIn();
	fire("watching");
	fire("closed");
	assert.match(card.$.status.content, /cancelled\. If the sign-in page showed an error, check the client ID/);
});

test("an http(s) redirect is no pattern; the escaping takes every special character", () => {
	const { card } = load();
	assert.strictEqual(card.redirectPatternFor("http://localhost/x"), undefined);
	assert.strictEqual(card.redirectPatternFor("msauth.com.microsoft.teams://auth"), undefined);
	assert.strictEqual(card.redirectPatternFor("a.b+c:/x?y"), "a[.]b\\+c:/x\\?y");
	assert.strictEqual(card.redirectPatternFor("a:/x=y"), undefined, "a pattern window features cannot carry");
});

// --- EXPERIMENTAL cookie sign-in (Google Drive COOKIE_SESSION) ---------------------------------
test("cookie sign-in: userClient false skips the client setup, and a plain Google login opens", () => {
	const { card, calls, opened } = load({ answers: {
		getClientInfo: { returnValue: true, userClient: false },
		getAuthorizeUrl: { returnValue: true, cookieSignIn: true,
			url: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fdrive.google.com%2F",
			successPrefix: "https://drive.google.com/" },
	} });
	// No OAuth-client setup UI for a service that is not userClient.
	assert.notStrictEqual(card.$.clientSetup.showing, true);
	assert.strictEqual(card._setupMode, undefined);
	card.performSignIn();
	assert.deepStrictEqual(calls.map((c) => c.method), ["getClientInfo", "getAuthorizeUrl"]);
	// A top-level Google login window, watching the post-login redirect to drive.google.com.
	assert.strictEqual(opened.length, 1);
	assert.match(opened[0].url, /accounts\.google\.com\/ServiceLogin/);
	assert.match(opened[0].features, /"redirectPrefix":"https:\/\/drive\.google\.com\/"/);
	assert.strictEqual(card._cookieMode, true);
});

test("cookie sign-in: reaching the success prefix calls confirmSession (no code) and returns its creds", () => {
	const { card, calls, fire } = load({ answers: {
		getClientInfo: { returnValue: true, userClient: false },
		getAuthorizeUrl: { returnValue: true, cookieSignIn: true,
			url: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fdrive.google.com%2F",
			successPrefix: "https://drive.google.com/" },
		confirmSession: { returnValue: true, username: "me@gmail.com", alias: "Me",
			credentials: { common: { mode: "cookie", authUser: 0, email: "me@gmail.com" } } },
	} });
	card.performSignIn();
	fire("watching");
	// Google finishes login and redirects to the continue target: that IS success in cookie mode.
	fire("redirect", "https://drive.google.com/drive/my-drive");
	const names = calls.map((c) => c.method);
	assert.deepStrictEqual(names, ["getClientInfo", "getAuthorizeUrl", "confirmSession"]);
	assert.ok(names.indexOf("exchangeCode") < 0, "no code exchange in cookie mode");
	const cs = calls.find((c) => c.method === "confirmSession");
	assert.deepStrictEqual(cs.args, {}, "confirmSession takes no code");
	// The account is created with the cookie creds + the template tag.
	assert.strictEqual(card.$.xresult.sent.length, 1);
	const sent = card.$.xresult.sent[0];
	assert.strictEqual(sent.username, "me@gmail.com");
	assert.deepStrictEqual(sent.credentials.common, { mode: "cookie", authUser: 0, email: "me@gmail.com" });
	assert.strictEqual(sent.templateId, "com.palm.gdrive");
});

// --- Device-code sign-in (Google Drive DEVICE_CODE) --------------------------------------------
// Google blocks its login in WAM's engine, so getAuthorizeUrl answers with a code to show instead
// of a sign-in URL; the card polls pollDeviceAuth until the user approves on another device. The
// sandbox's setTimeout only fires a zero delay, so the poll is driven here by calling pollDeviceOnce.
const DEVICE_AUTH = { returnValue: true, deviceSignIn: true, userCode: "WXYZ-ABCD",
	verificationUrl: "https://www.google.com/device", interval: 5, expiresIn: 1800 };

test("device sign-in: the code and where to enter it are shown, and no sign-in window opens", () => {
	const { card, calls, opened } = load({ answers: {
		getClientInfo: { returnValue: true, userClient: false },
		getAuthorizeUrl: DEVICE_AUTH,
	} });
	card.performSignIn();
	assert.deepStrictEqual(calls.map((c) => c.method), ["getClientInfo", "getAuthorizeUrl"]);
	assert.strictEqual(opened.length, 0, "device mode opens no sign-in window");
	assert.strictEqual(card._deviceMode, true);
	assert.match(card.$.status.content, /WXYZ-ABCD/);
	assert.match(card.$.status.content, /www\.google\.com\/device/);
});

test("device sign-in: polling returns the tokens as the account, with the template tag", () => {
	let n = 0;
	const { card, calls } = load({ answers: {
		getClientInfo: { returnValue: true, userClient: false },
		getAuthorizeUrl: DEVICE_AUTH,
		pollDeviceAuth: () => (++n < 2 ? { returnValue: true, status: "pending" }
			: { returnValue: true, status: "ok", username: "u@example.test", alias: "U Ser",
				credentials: { common: { accessToken: "AT", refreshToken: "RT", expiresAt: 123 } } }),
	} });
	card.performSignIn();
	card.pollDeviceOnce();   // pending
	assert.strictEqual(card.$.xresult.sent.length, 0, "still waiting after a pending poll");
	card.pollDeviceOnce();   // approved
	assert.deepStrictEqual(calls.map((c) => c.method),
		["getClientInfo", "getAuthorizeUrl", "pollDeviceAuth", "pollDeviceAuth"]);
	assert.strictEqual(card.$.xresult.sent.length, 1);
	const sent = card.$.xresult.sent[0];
	assert.strictEqual(sent.username, "u@example.test");
	assert.deepStrictEqual(sent.credentials.common, { accessToken: "AT", refreshToken: "RT", expiresAt: 123 });
	assert.strictEqual(sent.templateId, "com.palm.gdrive");
});

test("device sign-in: a decline shows a message, creates no account, and leaves the sign-in retryable", () => {
	const { card } = load({ answers: {
		getClientInfo: { returnValue: true, userClient: false },
		getAuthorizeUrl: DEVICE_AUTH,
		pollDeviceAuth: { returnValue: true, status: "denied", error: "access_denied" },
	} });
	card.performSignIn();
	card.pollDeviceOnce();
	assert.strictEqual(card.$.xresult.sent.length, 0);
	assert.match(card.$.status.content, /declined/i);
	assert.strictEqual(card.$.signInButton.disabled, false);
});
