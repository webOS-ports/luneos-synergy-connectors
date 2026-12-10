// node --test tests/unit
// Optional video providers (config.js OPTIONAL_PROVIDERS): the ones that come in packages of their
// own are loaded when installed as providers/<name>.js and left out when not; the built-in ones
// (PROVIDERS) must be there. On a stand-in service directory.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require(path.join(__dirname, "../../video/_core/service/org.webosports.service.videos"));

function tmpService(t, { installed = [] } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videos-optional-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const svc = path.join(dir, "usr/palm/services/org.webosports.service.videos");
	fs.mkdirSync(path.join(svc, "providers"), { recursive: true });
	for (const n of installed) { fs.writeFileSync(path.join(svc, "providers", n + ".js"), "module.exports = { id: " + JSON.stringify(n) + " };\n"); }
	return svc;
}

test("left out when not installed, loaded when they are; built-in ones must be there", (t) => {
	const logs = [];
	const log = { log: (s) => logs.push(s) };
	const cfg = { SERVICE_NAME: "svc", PROVIDERS: ["jellyfin"], OPTIONAL_PROVIDERS: ["youtube", "other"] };
	const none = tmpService(t, { installed: ["jellyfin"] });
	assert.deepStrictEqual(service.loadProviders(cfg, none, log).map((p) => p.id), ["jellyfin"]);
	assert.deepStrictEqual(logs, ["svc: youtube is not installed", "svc: other is not installed"]);
	const yt = tmpService(t, { installed: ["jellyfin", "youtube"] });
	assert.deepStrictEqual(service.loadProviders(cfg, yt, log).map((p) => p.id), ["jellyfin", "youtube"]);
	const missing = tmpService(t, { installed: [] });
	assert.throws(() => service.loadProviders(cfg, missing, log), /provider jellyfin is not installed/);
	assert.deepStrictEqual(service.loadProviders({ SERVICE_NAME: "svc", PROVIDERS: ["jellyfin"] }, yt, log).map((p) => p.id), ["jellyfin"],
		"no OPTIONAL_PROVIDERS");
});

test("the service's own config: built-in providers and optional ones apart", () => {
	const c = service.Config;
	assert.ok(Array.isArray(c.OPTIONAL_PROVIDERS));
	assert.deepStrictEqual(c.OPTIONAL_PROVIDERS.filter((n) => c.PROVIDERS.includes(n)), [], "none is both");
});
