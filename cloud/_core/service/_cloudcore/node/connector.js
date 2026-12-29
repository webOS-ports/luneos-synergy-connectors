/* connector.js - one cloud connector service: Config + adapter + the generic commands, on the bus.
 *
 *   module.exports = connector({
 *       config,                         // the provider's config.js Config
 *       errorCode: "DROPBOX_API_ERROR", // what a provider HTTP error replies
 *       describe,                       // optional (status, body) -> errorText for those
 *       adapter: ({ config, http, errors }) => adapter,  // the provider's API, see commands.js
 *       methods: (deps) => ({ listAlbums: {...}, .. }),  // optional: extra or replaced methods
 *   });
 *
 * The launcher (jsservicelauncher bootstrap-node.js) does require(service_dir) for a service
 * directory with a package.json, then calls the module's run(appId). Nothing starts on require,
 * so a test can require the service and start() it on a stand-in bus and fetch.
 *
 * deps, for the methods factory: { config, http, adapter, oauth, store, clients, log, withAccount,
 *   call, mapLimit (pool.js), photoCopies, errors } (photoCopies: photocopies.js, for photos
 *   fetched to local files).
 * oauth is null for a connector whose Config has no TOKEN_URL (or that passes oauth:false).
 */
"use strict";

const errors = require("./errors.js");
const { createBus } = require("./bus.js");
const { createHttp } = require("./http.js");
const { createOAuth } = require("./oauth.js");
const { createAccountStore } = require("./creds.js");
const { createClientStore } = require("./clients.js");
const { createCommands, createAccountRunner } = require("./commands.js");
const { mapLimit } = require("./pool.js");
const { photoCopies } = require("./photocopies.js");

function connector(spec) {
	const { config } = spec;
	let running = null;

	// A new instance on `palmbus` each time (a test starts many); run() starts the one.
	// timeouts: { timeoutMs, idleTimeoutMs } for http.js, jobOptions the listings' job clocks
	// (jobs.js): tests shorten them. clientDir: where a user's own OAuth client is kept
	// (clients.js), Config.CLIENT_DIR or /media/cryptofs/<service> by default.
	function start({ palmbus, fetch, exit, idleMs, log = console, random, timeouts = {}, jobOptions, clientDir } = {}) {
		const bus = createBus({ palmbus, name: config.SERVICE_NAME, exit, idleMs, log, jobOptions });
		const http = createHttp(Object.assign({ fetch, errorCode: spec.errorCode, describe: spec.describe }, timeouts));
		const clients = createClientStore({ config, log,
			dir: clientDir || config.CLIENT_DIR || ("/media/cryptofs/" + config.SERVICE_NAME) });
		const oauth = (spec.oauth === false || !config.TOKEN_URL) ? null : createOAuth({ config, http, random, clients });
		const adapter = spec.adapter({ config, http, errors });
		const store = createAccountStore({ call: bus.call, log });
		const deps = { config, http, adapter, oauth, store, clients, log, call: bus.call, mapLimit,
			photoCopies, errors,
			withAccount: createAccountRunner({ store, oauth }) };
		const methods = Object.assign(createCommands({ config, adapter, store, oauth, clients }),
			spec.methods ? spec.methods(deps) : {});
		bus.serve(methods);
		log.log(config.SERVICE_NAME + ": up (" + Object.keys(methods).length + " methods, node " + process.version + ")");
		return { bus, methods, adapter, oauth, http, store, clients };
	}

	function run() {
		if (running) { return running; }
		process.title = config.SERVICE_NAME;
		// palmbus is the launcher's: it is there on the device and nowhere else.
		running = start({ palmbus: require("palmbus") });
		return running;
	}

	return { config, start, run };
}

module.exports = { connector };
