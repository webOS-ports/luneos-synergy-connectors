// node --test tests/unit
// Casting (video/_core/service/.../cast.js): a stand-in SSDP that finds one MediaRenderer, a
// stand-in fetch that serves its description and answers AVTransport SOAP, and - for a local file -
// the real scoped file server. Discovery, handing a stream or a file over, the status read back,
// the controls, stopping, and the errors a TV gives are all driven as the app drives them.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { fakePalmbus, fakeFetch } = require("./lib/fakes.js");

const SVC = path.join(__dirname, "../../video/_core/service/org.webosports.service.videos");
const core = require(path.join(SVC, "core.js"));
const service = require(SVC);
const C = require(path.join(SVC, "contract.js"));
const { createCast, hms, msFromHms, mapState, faultCode, buildDidl, parseRenderer } = require(path.join(SVC, "cast.js"));
const { createFileServer } = require(path.join(SVC, "httpserver.js"));

const RHOST = "192.168.50.30";
const LOCATION = "http://" + RHOST + ":8000/desc.xml";
const CONTROL = "http://" + RHOST + ":8000/AVTransport/control";
const UDN = "11111111-2222-3333-4444-555555555555";
const VIDEOS = { appId: "org.webosports.app.videoplayer 1" };

const DESC =
	"<?xml version=\"1.0\"?><root xmlns=\"urn:schemas-upnp-org:device-1-0\"><device>" +
	"<deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>" +
	"<friendlyName>Living Room TV</friendlyName><modelName>OLED55</modelName>" +
	"<UDN>uuid:" + UDN + "</UDN>" +
	"<iconList><icon><mimetype>image/png</mimetype><width>48</width><url>/icon.png</url></icon></iconList>" +
	"<serviceList>" +
	"<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>" +
	"<controlURL>/RenderingControl/control</controlURL></service>" +
	"<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>" +
	"<controlURL>/AVTransport/control</controlURL></service>" +
	"</serviceList></device></root>";

function envelope(inner) {
	return "<?xml version=\"1.0\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body>" + inner + "</s:Body></s:Envelope>";
}
const AVNS = "xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"";
// The transport state the fake TV reports; tests change it.
let tvState = "PLAYING", tvPos = "0:00:05", tvDur = "0:10:00", avtFault = null;

function soapReply(req) {
	const action = /#([A-Za-z]+)"/.exec(req.headers.SOAPAction || req.headers.soapaction || "");
	const name = action ? action[1] : "";
	if (avtFault && (name === "SetAVTransportURI" || name === "Play")) {
		return { status: 500, body: envelope("<s:Fault><detail><UPnPError xmlns=\"urn:schemas-upnp-org:control-1-0\"><errorCode>" +
			avtFault + "</errorCode></UPnPError></detail></s:Fault>") };
	}
	if (name === "GetTransportInfo") {
		return { status: 200, body: envelope("<u:GetTransportInfoResponse " + AVNS + "><CurrentTransportState>" + tvState +
			"</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus></u:GetTransportInfoResponse>") };
	}
	if (name === "GetPositionInfo") {
		return { status: 200, body: envelope("<u:GetPositionInfoResponse " + AVNS + "><TrackDuration>" + tvDur +
			"</TrackDuration><RelTime>" + tvPos + "</RelTime></u:GetPositionInfoResponse>") };
	}
	return { status: 200, body: envelope("<u:" + name + "Response " + AVNS + "></u:" + name + "Response>") };
}

function routes() {
	return [
		["GET", /\/desc\.xml$/, () => ({ status: 200, body: DESC })],
		["POST", /\/AVTransport\/control$/, soapReply],
	];
}

// A controllable interval clock, so a poll tick fires when the test says.
function fakeTimers() {
	const ivs = new Set();
	return {
		setInterval: (fn) => { const o = { fn, unref() {} }; ivs.add(o); return o; },
		clearInterval: (o) => ivs.delete(o),
		async tick() { for (const o of Array.from(ivs)) { await o.fn(); } },
		get count() { return ivs.size; },
	};
}

const IFACES = () => ({ wlan0: [{ family: "IPv4", internal: false, address: "192.168.50.5" }],
	lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }] });

function makeCast({ fileServer = null, timers = fakeTimers() } = {}) {
	const { fetch, requests } = fakeFetch(routes());
	const http = core.createHttp({ fetch });
	const ssdp = { search: async () => [{ location: LOCATION, usn: "uuid:" + UDN, st: "", server: "" }] };
	const cast = createCast({ ssdp, http, log: { log() {}, error() {} }, fileServer, interfaces: IFACES,
		setInterval: timers.setInterval, clearInterval: timers.clearInterval, searchWaitMs: 1, pollMs: 1 });
	return { cast, requests, timers };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// A stand-in for the bus subscription a subscribable handler is given.
function fakeSub() {
	let onCancel = null;
	const pushes = [];
	return { pushes, subscription: { open: true, push: (o) => pushes.push(o), onCancel: (fn) => { onCancel = fn; } },
		cancel: () => { if (onCancel) { onCancel(); } } };
}
const sent = (requests, action) => requests.filter((r) => r.method === "POST" && new RegExp("#" + action + "\"").test(r.headers.SOAPAction || ""));
const argOf = (body, tag) => { const m = new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">").exec(body || ""); return m ? m[1] : null; };

test("time helpers round-trip between ms and H:MM:SS", () => {
	assert.equal(hms(0), "0:00:00");
	assert.equal(hms(12000), "0:00:12");
	assert.equal(hms(3723000), "1:02:03");
	assert.equal(msFromHms("0:00:12"), 12000);
	assert.equal(msFromHms("1:02:03"), 3723000);
	assert.equal(msFromHms("0:00:12.500"), 12500);
	assert.equal(msFromHms("NOT_IMPLEMENTED"), null);
});

test("a description is read into a renderer, one without AVTransport is not", () => {
	const r = parseRenderer(DESC, LOCATION);
	assert.equal(r.id, UDN);
	assert.equal(r.name, "Living Room TV");
	assert.equal(r.model, "OLED55");
	assert.equal(r.control, CONTROL);
	assert.equal(r.icon, "http://" + RHOST + ":8000/icon.png");
	const server = "<root><device><deviceType>x</deviceType><UDN>uuid:z</UDN><serviceList><service>" +
		"<serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/c</controlURL>" +
		"</service></serviceList></device></root>";
	assert.equal(parseRenderer(server, LOCATION), null, "a media server is not a renderer");
});

test("a UPnP error maps to the cast error the app shows", () => {
	assert.equal(faultCode(705), C.ERRORS.RENDERER_BUSY);
	assert.equal(faultCode(714), C.ERRORS.FORMAT_UNSUPPORTED);
	assert.equal(faultCode(716), C.ERRORS.FORMAT_UNSUPPORTED);
	assert.equal(faultCode(718), C.ERRORS.CAST_FAILED);
});

test("the transport state becomes the engine state, a stop after play an end", () => {
	const s = { played: false };
	assert.equal(mapState({ state: "TRANSITIONING" }, 0, 0, s).state, "buffering");
	assert.equal(mapState({ state: "PLAYING" }, 0, 0, s).state, "playing");
	assert.equal(s.played, true);
	assert.equal(mapState({ state: "PAUSED_PLAYBACK" }, 0, 0, s).state, "paused");
	assert.equal(mapState({ state: "STOPPED" }, 600000, 600000, s).state, "ended", "stopped after playing is the end");
	assert.equal(mapState({ state: "STOPPED" }, 0, 0, { played: false }).state, "stopped", "stopped before it played is a stop");
	assert.equal(mapState({ state: "PLAYING", status: "ERROR_OCCURRED" }, 0, 0, s).state, "error");
});

test("the DIDL carries the title, the video link and a subtitle", () => {
	const didl = buildDidl({ title: "Episode & One", url: "http://h/v.mkv", mime: "video/x-matroska",
		subtitles: [{ url: "http://h/v.srt", format: "srt" }] });
	assert.match(didl, /<dc:title>Episode &amp; One<\/dc:title>/);
	assert.match(didl, /object\.item\.videoItem/);
	assert.match(didl, /protocolInfo="http-get:\*:video\/x-matroska:\*">http:\/\/h\/v\.mkv/);
	assert.match(didl, /CaptionInfoEx sec:type="srt">http:\/\/h\/v\.srt/);
});

test("discovery finds the renderer and pushes it to a subscriber", async () => {
	const { cast } = makeCast();
	const sub = fakeSub();
	const first = await cast.methods.castFindRenderers.handler({ subscribe: true }, sub);
	assert.deepEqual(first.renderers, [], "nothing is known the instant it subscribes");
	await delay(20);
	assert.equal(sub.pushes.length >= 1, true, "the search result is pushed");
	const r = sub.pushes[sub.pushes.length - 1].renderers[0];
	assert.deepEqual(r, { id: UDN, name: "Living Room TV", model: "OLED55",
		icon: "http://" + RHOST + ":8000/icon.png", canSeek: true, online: true });
	sub.cancel();
});

test("casting a server stream hands the URL to the TV and plays it", async () => {
	const { cast, requests } = makeCast();
	const r = await cast.methods.castStart.handler({ rendererId: UDN,
		media: { url: "http://192.168.50.30:8096/v.mp4", title: "Film", mimeType: "video/mp4", startMs: 12000 } });
	assert.equal(r.castUrl, "http://192.168.50.30:8096/v.mp4");
	assert.ok(r.session);
	const setUri = sent(requests, "SetAVTransportURI")[0];
	assert.ok(setUri, "SetAVTransportURI was sent");
	assert.equal(argOf(setUri.body, "CurrentURI"), "http://192.168.50.30:8096/v.mp4");
	assert.match(argOf(setUri.body, "CurrentURIMetaData"), /DIDL-Lite/, "the DIDL is sent, escaped");
	assert.equal(sent(requests, "Play").length, 1);
	await delay(10);
	const seek = sent(requests, "Seek")[0];
	assert.equal(argOf(seek.body, "Target"), "0:00:12", "it seeks to the start position");
});

test("casting a local file serves it from the device's LAN address", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-"));
	const file = path.join(dir, "movie.mkv");
	fs.writeFileSync(file, "x".repeat(1000));
	const fileServer = createFileServer({ log: { log() {}, error() {} }, idleMs: 0 });
	const { cast, requests } = makeCast({ fileServer });
	try {
		const r = await cast.methods.castStart.handler({ rendererId: UDN, media: { localPath: file, title: "Movie" } });
		assert.match(r.castUrl, /^http:\/\/192\.168\.50\.5:\d+\/cast\/[a-f0-9]{32}$/, "served from our LAN ip on the TV's subnet");
		assert.equal(argOf(sent(requests, "SetAVTransportURI")[0].body, "CurrentURI"), r.castUrl);
		assert.equal(fileServer.count, 1, "the file is published for the cast");
		await cast.methods.castStop.handler({ session: r.session });
		assert.equal(fileServer.count, 0, "stopping the cast stops serving the file");
	} finally {
		fileServer.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a file the TV will not play comes back as FORMAT_UNSUPPORTED, nothing left serving", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-"));
	const file = path.join(dir, "movie.mkv");
	fs.writeFileSync(file, "x");
	const fileServer = createFileServer({ log: { log() {}, error() {} }, idleMs: 0 });
	const { cast } = makeCast({ fileServer });
	avtFault = 714;
	try {
		await assert.rejects(() => cast.methods.castStart.handler({ rendererId: UDN, media: { localPath: file, title: "Movie" } }),
			(e) => e.errorCode === C.ERRORS.FORMAT_UNSUPPORTED);
		assert.equal(fileServer.count, 0, "the file is not left served after a failed cast");
	} finally {
		avtFault = null;
		fileServer.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an unknown renderer is RENDERER_UNREACHABLE", async () => {
	const { cast } = makeCast();
	await assert.rejects(() => cast.methods.castStart.handler({ rendererId: "no-such", media: { url: "http://h/v.mp4" } }),
		(e) => e.errorCode === C.ERRORS.RENDERER_UNREACHABLE);
});

test("the status is polled and the moving place pushed", async () => {
	const timers = fakeTimers();
	const { cast } = makeCast({ timers });
	const started = await cast.methods.castStart.handler({ rendererId: UDN, media: { url: "http://h/v.mp4", title: "Film" } });
	const sub = fakeSub();
	tvState = "PLAYING"; tvPos = "0:00:05"; tvDur = "0:10:00";
	const first = await cast.methods.castStatus.handler({ subscribe: true, session: started.session }, sub);
	assert.equal(first.session, started.session);
	assert.equal(first.state, "buffering", "the first reply is quick, before a round trip");
	await timers.tick();
	const push = sub.pushes[sub.pushes.length - 1];
	assert.equal(push.state, "playing");
	assert.equal(push.positionMs, 5000);
	assert.equal(push.durationMs, 600000);
	sub.cancel();
	assert.equal(timers.count, 0, "the poll stops when the last watcher goes");
});

test("the controls drive the TV", async () => {
	const { cast, requests } = makeCast();
	const r = await cast.methods.castStart.handler({ rendererId: UDN, media: { url: "http://h/v.mp4" } });
	await cast.methods.castControl.handler({ session: r.session, action: "pause" });
	assert.equal(sent(requests, "Pause").length, 1);
	await cast.methods.castControl.handler({ session: r.session, action: "seek", positionMs: 90000 });
	assert.equal(argOf(sent(requests, "Seek").slice(-1)[0].body, "Target"), "0:01:30");
	await cast.methods.castControl.handler({ session: r.session, action: "play" });
	assert.equal(sent(requests, "Play").length, 2, "play again after the start play");
	await cast.methods.castStop.handler({ session: r.session });
	assert.equal(sent(requests, "Stop").length, 1);
	await assert.rejects(() => cast.methods.castControl.handler({ session: r.session, action: "pause" }),
		(e) => e.errorCode === C.ERRORS.NO_SESSION, "no controls once the session is gone");
});

test("over the bus: findRenderers subscribes, pushes, and ends on cancel", async () => {
	const { Handle } = fakePalmbus({ onCall: () => ({ returnValue: true }) });
	const { fetch } = fakeFetch(routes());
	const ssdp = { search: async () => [{ location: LOCATION, usn: "uuid:" + UDN }] };
	const timers = fakeTimers();
	const { bus } = service.start({ palmbus: { Handle }, fetch, ssdp, idleMs: 0, log: { log() {}, error() {} },
		fileServer: null, castOptions: { interfaces: IFACES, setInterval: timers.setInterval, clearInterval: timers.clearInterval, searchWaitMs: 1 } });
	try {
		const handle = Handle === undefined ? null : bus.handle;
		const call = handle.request("castFindRenderers", { subscribe: true }, Object.assign({ subscribe: true }, VIDEOS));
		const first = await call.first;
		assert.equal(first.returnValue, true);
		assert.deepEqual(first.renderers, []);
		await delay(20);
		assert.ok(call.replies.length >= 2, "a renderer update is pushed");
		assert.equal(call.replies[call.replies.length - 1].renderers[0].name, "Living Room TV");
		assert.equal(bus.subscriptions, 1);
		call.cancel();
		assert.equal(bus.subscriptions, 0, "the subscription is forgotten on cancel");
	} finally {
		bus.stop();
	}
});
