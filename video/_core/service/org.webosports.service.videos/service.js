/* service.js - org.webosports.service.videos: the video services of Synergy (Jellyfin, UPnP/DLNA,
 * PeerTube, Plex) for Videos, on _cloudcore/node's bus and HTTP.
 *
 * The launcher (run-js-service -> jsservicelauncher/bootstrap-node.js) requires this directory, as
 * it has a package.json, and calls run(). Nothing starts on require, so a test can start() the
 * service on a stand-in bus, fetch and SSDP. See videos.js for the methods and the provider API.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const core = require("./core.js");
const { createVideos } = require("./videos.js");
const { createSsdp } = require("./ssdp.js");
const { createFileServer, CAST_PORT } = require("./httpserver.js");
const Config = require("./config.js").Config;

// providers/<name>.js beside this file on the device; video/<name>/provider/ in the repository.
// dir is this directory (a test gives another).
function providerPath(name, dir = __dirname) {
	const installed = path.join(dir, "providers", name + ".js");
	if (fs.existsSync(installed)) { return installed; }
	const repo = path.join(dir, "../../../" + name + "/provider");
	return fs.existsSync(path.join(repo, "index.js")) ? repo : null;
}

function loadProvider(name, dir = __dirname) {
	const p = providerPath(name, dir);
	if (!p) { throw new Error(Config.SERVICE_NAME + ": provider " + name + " is not installed"); }
	return require(p);
}

// The built-in providers, which must be there, then the optional ones that are installed
// (each comes in its own package); one that is not is left out.
function loadProviders(config = Config, dir = __dirname, log = console) {
	const out = config.PROVIDERS.map((n) => loadProvider(n, dir));
	for (const n of config.OPTIONAL_PROVIDERS || []) {
		const p = providerPath(n, dir);
		if (p) { out.push(require(p)); } else { log.log(config.SERVICE_NAME + ": " + n + " is not installed"); }
	}
	return out;
}

function start({ palmbus, fetch, ssdp, exit, idleMs, log = console, timeouts = {}, random, fanOutMs,
	fileServer, castOptions } = {}) {
	const bus = core.createBus({ palmbus, name: Config.SERVICE_NAME, exit, idleMs, log });
	const http = core.createHttp(Object.assign({ fetch, errorCode: "VIDEO_SERVER_ERROR" }, timeouts));
	const providers = loadProviders(Config, __dirname, log);
	const methods = createVideos({ config: Config, providers, call: bus.call, http,
		ssdp: ssdp || createSsdp({ log }), log, random, fanOutMs,
		fileServer: fileServer !== undefined ? fileServer : createFileServer({ log, listenPort: CAST_PORT }), castOptions });
	bus.serve(methods);
	log.log(Config.SERVICE_NAME + ": up (" + Object.keys(methods).length + " methods, node " + process.version + ")");
	return { bus, methods, http, providers };
}

let running = null;
function run() {
	if (running) { return running; }
	process.title = Config.SERVICE_NAME;
	// palmbus is the launcher's: it is there on the device and nowhere else.
	running = start({ palmbus: require("palmbus") });
	return running;
}

module.exports = { start, run, Config, loadProviders };

if (require.main === module) { run(); }
