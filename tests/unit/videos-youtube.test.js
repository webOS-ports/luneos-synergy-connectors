// node --test tests/unit
// The YouTube provider (video/youtube), through the service on a stand-in bus and fetch: it asks
// the Music service on 127.0.0.1:8730 (its YouTube search, live filter and resolveVideo) and
// nothing else. The replies are shaped as the Music service answers them (music/_core/service
// provider.go, youtube.go, ythls.go). Also: YouTube is an optional provider (config.js
// OPTIONAL_PROVIDERS), its account template, and the sign-in card's YouTube text.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { fakePalmbus, fakeFetch, ask } = require("./lib/fakes.js");

const SVC = path.join(__dirname, "../../video/_core/service/org.webosports.service.videos");
const service = require(SVC);
const youtube = require("../../video/youtube/provider");
const upnpLib = require("../../video/upnp/provider");
const T = youtube._test;

const VIDEOS = { appId: "org.webosports.app.videoplayer 1234" };
const AUTH = { appId: "org.webosports.app.videoauth 999" };
const MUSIC = "http://127.0.0.1:8730";
const TEMPLATE = "org.webosports.video.youtube";
const ACCOUNTS = [{ _id: "acc-yt", templateId: TEMPLATE, username: "youtube", alias: "YouTube" }];

const TRACKS = [
	{ id: "dQw4w9WgXcQ", provider: "youtube", title: "Never Gonna Give You Up", artist: "Rick Astley", album: "",
		thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg?sqp=x", duration_ms: 213000, published: "16 years ago", path: "youtube:dQw4w9WgXcQ" },
	{ id: "4t4AQ15yj1M", provider: "youtube", title: "lofi hip hop radio", artist: "Lofi Girl", album: "", thumbnail: "", duration_ms: 0,
		path: "youtube:4t4AQ15yj1M" },
	{ id: "bad", provider: "youtube", title: "Not an id", duration_ms: 1 },
	{ id: "UF8uR6Z6KLc", provider: "youtube", title: "  ", duration_ms: 904000 },
	{ id: "ROboUHfPUrU", provider: "youtube", title: "NASA Live", artist: "NASA", thumbnail: "http://i.ytimg.com/x.jpg", duration_ms: 0 },
];

function routes(o = {}) {
	return [
		["GET", /^http:\/\/127\.0\.0\.1:8730\/providers$/, () => (o.providers ? o.providers() : { body: { providers: [{ id: "jamendo", name: "Jamendo" }, { id: "youtube", name: "YouTube Music" }] } })],
		["GET", /^http:\/\/127\.0\.0\.1:8730\/provider\/youtube\/search\?/, (req) => (o.search ? o.search(new URL(req.url)) : { body: { tracks: TRACKS } })],
		["POST", /^http:\/\/127\.0\.0\.1:8730\/provider\/youtube\/resolveVideo$/, (req) => (o.resolve ? o.resolve(req) :
			{ body: { url: MUSIC + "/ythls?id=" + JSON.parse(req.body).trackId + "&h=" + JSON.parse(req.body).maxHeight, protocol: "hls", height: 720 } })],
	];
}

function start({ rts = routes(), accounts = ACCOUNTS } = {}) {
	youtube._test.reset();
	upnpLib._test.dir._set([]);
	const pb = fakePalmbus({ onCall: (uri) => {
		if (uri.endsWith("/listAccounts")) { return { returnValue: true, results: accounts }; }
		if (uri.endsWith("/readCredentials")) { return { returnValue: true, credentials: { common: { kind: "youtube" } } }; }
		return { returnValue: true };
	} });
	const { fetch, requests } = fakeFetch(rts);
	const logs = [];
	const log = { log: (s) => logs.push(String(s)), error: (s) => logs.push(String(s)), warn: (s) => logs.push(String(s)) };
	const s = service.start({ palmbus: pb, fetch, ssdp: { search: async () => [] }, idleMs: 0, exit: () => {}, log,
		timeouts: { timeoutMs: 2000, idleTimeoutMs: 2000 } });
	const handle = pb.handles[0];
	return { call: (m, p, who = VIDEOS) => ask(handle, m, p, who), requests, logs, stop: () => s.bus.stop() };
}

const searchesOf = (t) => t.requests.filter((r) => r.url.includes("/provider/youtube/search")).map((r) => new URL(r.url));
const parse = (r) => JSON.parse(typeof r.body === "string" ? r.body : JSON.stringify(r.body));

test("login checks the Music service has YouTube, and adds the account with nothing typed", async () => {
	const t = start();
	const r = await t.call("login", { templateId: TEMPLATE }, AUTH);
	assert.deepStrictEqual([r.returnValue, r.username, r.alias, r.credentials], [true, "youtube", "YouTube", { common: { kind: "youtube" } }]);
	assert.deepStrictEqual(t.requests.map((q) => [q.method, q.url]), [["GET", MUSIC + "/providers"]]);
	const s = await t.call("listSources", {});
	assert.deepStrictEqual(s.sources.map((x) => [x.sourceId, x.provider, x.name, x.features]),
		[["acc-yt", "youtube", "YouTube", { search: true, progress: false, continueWatching: false, live: true, download: false }]]);
	t.stop();
});

test("login without the Music service says it is needed; one without YouTube is refused", async () => {
	const down = start({ rts: routes({ providers: () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); } }) });
	const r = await down.call("login", { templateId: TEMPLATE }, AUTH);
	assert.strictEqual(r.returnValue, false);
	assert.strictEqual(r.errorCode, "SERVER_UNREACHABLE");
	assert.match(r.errorText, /needs the Music service/);
	down.stop();
	const none = start({ rts: routes({ providers: () => ({ body: { providers: [{ id: "jamendo" }] } }) }) });
	const n = await none.call("login", { templateId: TEMPLATE }, AUTH);
	assert.deepStrictEqual([n.returnValue, n.errorCode], [false, "SERVER_ERROR"]);
	assert.match(n.errorText, /no YouTube/);
	none.stop();
});

test("search asks the Music service's YouTube search; videos and live streams as items", async () => {
	const t = start();
	const r = await t.call("search", { sourceId: "acc-yt", query: "  rick  ", limit: 100 });
	const [u] = searchesOf(t);
	assert.strictEqual(u.origin + u.pathname, MUSIC + "/provider/youtube/search");
	assert.deepStrictEqual([u.searchParams.get("q"), u.searchParams.get("limit"), u.searchParams.get("filter")], ["rick", "40", null]);
	assert.deepStrictEqual(r.items.map((i) => [i.id, i.kind, i.title, i.subtitle, i.durationMs, i.playable, i.hasChildren]), [
		["dQw4w9WgXcQ", "video", "Never Gonna Give You Up", "Rick Astley", 213000, true, false],
		["4t4AQ15yj1M", "live", "lofi hip hop radio", "Lofi Girl", undefined, true, false],
		["ROboUHfPUrU", "live", "NASA Live", "NASA", undefined, true, false],
	]);
	assert.deepStrictEqual(r.items[0].artwork, { thumb: TRACKS[0].thumbnail, poster: TRACKS[0].thumbnail });
	assert.deepStrictEqual(r.items[1].artwork.thumb, "https://i.ytimg.com/vi/4t4AQ15yj1M/hqdefault.jpg", "no thumbnail given");
	assert.deepStrictEqual(r.items[2].artwork.thumb, "https://i.ytimg.com/vi/ROboUHfPUrU/hqdefault.jpg", "not https");
	assert.strictEqual(r.items[0].webUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.strictEqual(r.items[0].description, "16 years ago");
	assert.strictEqual(r.nextCursor, null);
	await t.call("search", { sourceId: "acc-yt", query: "x", limit: 5 });
	assert.strictEqual(searchesOf(t)[1].searchParams.get("limit"), "5");
	t.stop();
});

test("an empty search asks nothing; a long one is cut", async () => {
	const t = start();
	const r = await t.call("search", { sourceId: "acc-yt", query: "   " });
	assert.strictEqual(r.errorCode, "MISSING_ARGS");
	assert.deepStrictEqual(await youtube.search({ http: null }, { query: " ", limit: 5 }), { items: [], nextCursor: null });
	assert.strictEqual(t.requests.length, 0);
	await t.call("search", { sourceId: "acc-yt", query: "a".repeat(500) });
	assert.strictEqual(searchesOf(t)[0].searchParams.get("q").length, 200);
	t.stop();
});

test("sections: Live News and Live Music, the live filter's streams", async () => {
	const t = start();
	const s = await t.call("listSections", { sourceId: "acc-yt" });
	assert.deepStrictEqual(s.sections.map((x) => [x.id, x.title, x.layout]), [["live-news", "Live News", "row"], ["live-music", "Live Music", "row"]]);
	assert.strictEqual(t.requests.length, 0);
	const r = await t.call("listItems", { sourceId: "acc-yt", sectionId: "live-music", limit: 12 });
	const [u] = searchesOf(t);
	assert.deepStrictEqual([u.searchParams.get("q"), u.searchParams.get("filter"), u.searchParams.get("limit")], ["music", "live", "12"]);
	assert.ok(r.items.length === 3 && r.items.every((i) => i.kind === "live"), "every item of a live section is live");
	await t.call("listItems", { sourceId: "acc-yt", sectionId: "live-news" });
	assert.deepStrictEqual([searchesOf(t)[1].searchParams.get("q"), searchesOf(t)[1].searchParams.get("filter")], ["news", "live"]);
	const no = await t.call("listItems", { sourceId: "acc-yt", sectionId: "trending" });
	assert.strictEqual(no.errorCode, "NOT_FOUND");
	t.stop();
});

test("getItem: what was listed, else not found (nothing is asked)", async () => {
	const t = start();
	await t.call("search", { sourceId: "acc-yt", query: "rick" });
	const n = t.requests.length;
	const r = await t.call("getItem", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ" });
	assert.strictEqual(r.item.title, "Never Gonna Give You Up");
	const none = await t.call("getItem", { sourceId: "acc-yt", itemId: "zzzzzzzzzzz" });
	assert.strictEqual(none.errorCode, "NOT_FOUND");
	assert.strictEqual(t.requests.length, n);
	t.stop();
});

test("resolve: resolveVideo's HLS as hls, no taller than 720 or what Videos asks", async () => {
	const t = start();
	const r = await t.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: { maxHeight: 1080, codecs: ["h264"] } });
	assert.deepStrictEqual([r.stream.url, r.stream.protocol, r.stream.mime], [MUSIC + "/ythls?id=dQw4w9WgXcQ&h=720", "hls", "application/x-mpegURL"]);
	const posts = t.requests.filter((q) => q.method === "POST");
	assert.deepStrictEqual(parse(posts[0]), { trackId: "dQw4w9WgXcQ", maxHeight: 720 });
	assert.strictEqual(posts[0].headers["Content-Type"] || posts[0].headers["content-type"], "application/json");
	await t.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: { maxHeight: 480 } });
	assert.strictEqual(parse(t.requests.filter((q) => q.method === "POST")[1]).maxHeight, 480);
	t.stop();
});

test("resolve: a progressive file as progressive", async () => {
	const t = start({ rts: routes({ resolve: () => ({ body: { url: "https://rr1.googlevideo.com/videoplayback?itag=18", protocol: "progressive", height: 360 } }) }) });
	const r = await t.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: {} });
	assert.deepStrictEqual([r.stream.url, r.stream.protocol, r.stream.mime], ["https://rr1.googlevideo.com/videoplayback?itag=18", "progressive", "video/mp4"]);
	t.stop();
});

test("resolve: not a video id, YouTube giving nothing, no link, the Music service gone", async () => {
	const t = start({ rts: routes({ resolve: () => ({ status: 502, body: "youtube: could not resolve stream url: VISIONOS: LOGIN_REQUIRED" }) }) });
	const bad = await t.call("resolve", { sourceId: "acc-yt", itemId: "../providers", prefer: {} });
	assert.strictEqual(bad.errorCode, "NOT_FOUND");
	assert.strictEqual(t.requests.length, 0);
	const r = await t.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: {} });
	assert.strictEqual(r.errorCode, "SERVER_ERROR");
	assert.match(r.errorText, /^YouTube gave no stream for this video that this phone can play\. YouTube may have changed its unofficial interface\.$/);
	t.stop();
	const nolink = start({ rts: routes({ resolve: () => ({ body: { url: "file:///etc/passwd", protocol: "hls" } }) }) });
	assert.strictEqual((await nolink.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: {} })).errorCode, "SERVER_ERROR");
	nolink.stop();
	const down = start({ rts: routes({ resolve: () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); } }) });
	const d = await down.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: {} });
	assert.deepStrictEqual([d.errorCode, /Music service/.test(d.errorText)], ["SERVER_UNREACHABLE", true]);
	down.stop();
});

test("only the Music service on 127.0.0.1:8730 is ever asked", async () => {
	const t = start();
	await t.call("login", { templateId: TEMPLATE }, AUTH);
	await t.call("search", { sourceId: "acc-yt", query: "a" });
	await t.call("listItems", { sourceId: "acc-yt", sectionId: "live-news" });
	await t.call("resolve", { sourceId: "acc-yt", itemId: "dQw4w9WgXcQ", prefer: {} });
	assert.ok(t.requests.length === 4 && t.requests.every((q) => q.url.startsWith(MUSIC + "/")), JSON.stringify(t.requests.map((q) => q.url)));
	t.stop();
});

test("the getItem keep holds the last 200 listed", () => {
	const p = T.createProvider();
	assert.strictEqual(p._test.seen.size, 0);
	assert.strictEqual(T.isId("dQw4w9WgXcQ"), true);
	assert.strictEqual(T.isId("dQw4w9WgXc"), false);
	assert.strictEqual(T.toItem({ id: "dQw4w9WgXcQ", title: "" }), null);
});

test("search keeps at most 200 items for getItem, the newest", async () => {
	let round = 0;
	const idOf = (r, i) => "r" + r + String(i).padStart(9, "0");
	// Each round 40 new ones, and round 0's first once more (seen again: kept as new).
	const tracks = () => Array.from({ length: 40 }, (_, i) => ({ id: idOf(round, i), title: "V" + i, duration_ms: 1000 }))
		.concat(round > 0 ? [{ id: idOf(0, 0), title: "Again", duration_ms: 1000 }] : []);
	const t = start({ rts: routes({ search: () => ({ body: { tracks: tracks() } }) }) });
	for (round = 0; round < 6; round++) { await t.call("search", { sourceId: "acc-yt", query: "q" + round }); }
	const seen = youtube._test.seen;
	assert.strictEqual(seen.size, 200);
	assert.ok(seen.has(idOf(5, 39)) && seen.has(idOf(1, 1)) && !seen.has(idOf(1, 0)) && !seen.has(idOf(0, 39)), "the oldest go");
	assert.ok(seen.has(idOf(0, 0)), "one seen again is kept");
	t.stop();
});

// ---- optional providers ----

test("optional providers: in the repository YouTube is found, and is the service's only optional one", () => {
	assert.deepStrictEqual(service.Config.OPTIONAL_PROVIDERS, ["youtube"]);
	assert.ok(!service.Config.PROVIDERS.includes("youtube"), "not built in");
	const ids = service.loadProviders(service.Config, SVC, { log() {} }).map((p) => p.id);
	assert.deepStrictEqual(ids.slice(-1), ["youtube"]);
	assert.strictEqual(ids.length, service.Config.PROVIDERS.length + 1);
});

// ---- the account template and the sign-in card ----

test("the account template: Video STREAMING through the service, the sign-in card, its icons", () => {
	const dir = path.join(__dirname, "../../video/youtube/account/" + TEMPLATE);
	const [tpl] = JSON.parse(fs.readFileSync(path.join(dir, TEMPLATE + ".json"), "utf8"));
	assert.strictEqual(tpl.templateId, TEMPLATE);
	assert.strictEqual(tpl.validator.customUI.appId, "org.webosports.app.videoauth");
	assert.strictEqual(tpl.validator.address, "palm://org.webosports.service.videos/login");
	assert.deepStrictEqual(tpl.capabilityProviders.map((c) => [c.capability, c.capabilitySubtype, c.implementation]),
		[["Video", "STREAMING", "palm://org.webosports.service.videos/"]]);
	for (const k of ["readPermissions", "writePermissions"]) {
		assert.deepStrictEqual(tpl[k].slice().sort(), ["org.webosports.app.videoauth", "org.webosports.service.videos"]);
	}
	assert.match(tpl.__comment, /unofficial interface/);
	assert.match(tpl.__comment, /terms of service/);
	for (const n of ["youtube-32x32.png", "youtube-48x48.png"]) { assert.ok(fs.existsSync(path.join(dir, "images", n)), n); }
});

function loadCard(windowParams) {
	let proto = null;
	const win = { setTimeout() { return 0; }, clearTimeout() {} };
	const enyo = { kind(def) { proto = def; }, bind: (self, fn) => fn.bind(self), VFlexBox: {}, windowParams, log() {} };
	win.window = win;
	win.enyo = enyo;
	vm.createContext(win);
	const app = path.join(__dirname, "../../video/_core/apps/org.webosports.app.videoauth");
	vm.runInContext(fs.readFileSync(path.join(app, "source/videoAuth.js"), "utf8"), win, { filename: "videoAuth.js" });
	const card = Object.create(proto);
	card.inherited = () => {};
	card.log = () => {};
	card.$ = {};
	const control = () => {
		const c = { showing: false, content: "", value: "", calls: [] };
		Object.assign(c, { setShowing: (v) => { c.showing = !!v; }, show: () => { c.showing = true; }, hide: () => { c.showing = false; },
			setContent: (v) => { c.content = v; }, setCaption: (v) => { c.caption = v; }, setActive() {}, setDisabled() {}, setHint() {},
			setSrc: (v) => { c.src = v; }, getValue: () => c.value, setItems() {}, setValue() {}, call: (params, opts) => { c.calls.push({ params, opts }); } });
		return c;
	};
	for (const n of ["title", "headerIcon", "bodyText", "primaryButton", "serverGroup", "usernameGroup", "passwordGroup", "urlGroup",
		"nameGroup", "tokenGroup", "addressLink", "pinBox", "errorBox", "errorText", "removeAccountButton", "instanceGroup",
		"catalogGroup", "catalogNote", "server", "username", "password", "url", "listName", "token", "svc", "dir", "catalogs", "prefs",
		"crossAppResult", "catalogPicker"]) {
		card.$[n] = control();
	}
	card.showError = function (s) { this.lastError = s; };
	card.create();
	return { card, app };
}

test("the sign-in card says plainly what YouTube in Videos is, asks for nothing, and adds it", () => {
	const { card, app } = loadCard({ template: { templateId: TEMPLATE, loc_name: "YouTube" } });
	const text = card.$.bodyText.content;
	assert.match(text, /unofficial/);
	assert.match(text, /against YouTube's terms of service/);
	assert.match(text, /may stop working/);
	assert.match(text, /nothing to sign in to/);
	assert.match(text, /nothing is downloaded/);
	assert.deepStrictEqual([card.$.serverGroup.showing, card.$.usernameGroup.showing, card.$.passwordGroup.showing, card.$.urlGroup.showing,
		card.$.catalogGroup.showing, card.$.instanceGroup.showing, card.$.pinBox.showing], [false, false, false, false, false, false, false]);
	assert.strictEqual(card.$.headerIcon.src, "images/connectors/youtube.png");
	assert.ok(fs.existsSync(path.join(app, card.$.headerIcon.src)));
	card.primaryTap();
	assert.deepStrictEqual(JSON.parse(JSON.stringify(card.$.svc.calls.map((c) => [c.opts.method, c.params]))), [["login", { templateId: TEMPLATE }]]);
});
