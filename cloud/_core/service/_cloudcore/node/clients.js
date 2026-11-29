/* clients.js - the OAuth client a connector signs in with, where the user brings their own.
 *
 *   const clients = createClientStore({ config, dir });
 *   clients.current()        -> { id, secret, type, redirectUri, source } or null
 *   clients.forCreds(creds)  -> the client the account's tokens were issued to
 *   clients.set({ clientId, clientSecret, clientType })  -> the new current client
 *   clients.clear()
 *   clients.info()           -> what the sign-in shows (never the secret)
 *   clients.credsFields(c)   -> what an account keeps of its client, {} for the image's
 *
 * Some providers will not let one client serve every user of an image: Google caps an
 * unverified app that asks for the restricted drive scope at 100 users, for life. A connector
 * for one of those has Config.USER_CLIENT, and the user registers a client of their own with
 * the provider and gives it in the sign-in (cloud-auth -> setClient), as the Spotify sign-in
 * takes the user's own developer app. Where the client comes from, first found:
 *
 *   "device"  <dir>/oauth-client.json, written by set() (directory 0700, file 0600)
 *   "image"   Config.CLIENT_ID (and CLIENT_SECRET), once the build filled them in
 *
 * With neither there is no client and the sign-in asks for one. A connector without USER_CLIENT
 * has the image client only, placeholder or not, as before.
 *
 * A refresh token is only good with the client that got it, so an account signed in with the
 * device client keeps that client in its credentials (clientId, clientSecret, clientType) and is
 * refreshed with it; set() and clear() then do not sign existing accounts out. An account with
 * no clientId in its credentials is the image client's.
 *
 * USER_CLIENT, in the provider's config.js:
 *   types: { <name>: { secret: true|false, redirectUri: (clientId) => string, label } }
 *          the first is the default
 *   idPattern       RegExp a client id matches (after white space is trimmed)
 *   secretPattern   RegExp a secret matches
 *   setup           passed to the sign-in as it is (links and texts of the provider's console)
 */
"use strict";

const fsDefault = require("node:fs");
const path = require("node:path");
const { CloudError } = require("./errors.js");

const FILE = "oauth-client.json";

const isPlaceholder = (v) => typeof v !== "string" || v === "" || v.indexOf("PLACEHOLDER") === 0;

function createClientStore({ config, dir, fs = fsDefault, log = console }) {
	const spec = config.USER_CLIENT || null;
	const file = dir ? path.join(dir, FILE) : null;
	const typeNames = spec ? Object.keys(spec.types || {}) : [];

	function typeOf(name) {
		const n = name || typeNames[0];
		return spec && Object.prototype.hasOwnProperty.call(spec.types, n) ? { name: n, def: spec.types[n] } : null;
	}

	function imageClient() {
		if (spec && isPlaceholder(config.CLIENT_ID)) { return null; }
		return { id: config.CLIENT_ID, secret: isPlaceholder(config.CLIENT_SECRET) ? null : config.CLIENT_SECRET,
			type: null, redirectUri: config.REDIRECT_URI, source: "image" };
	}

	// A client as given (by the user, or read back from the file or the credentials), checked
	// against USER_CLIENT -> the client, or a CloudError naming what is wrong with it.
	function check({ clientId, clientSecret, clientType }, source) {
		const t = typeOf(clientType);
		if (!t) { return new CloudError("BAD_CLIENT", "unknown client type " + String(clientType)); }
		const id = typeof clientId === "string" ? clientId.trim() : "";
		if (!spec.idPattern.test(id)) { return new CloudError("BAD_CLIENT_ID", "that is not a client id of this provider"); }
		let secret = null;
		if (t.def.secret) {
			secret = typeof clientSecret === "string" ? clientSecret.trim() : "";
			if (!spec.secretPattern.test(secret)) { return new CloudError("BAD_CLIENT_SECRET", "a client of this type needs its secret"); }
		}
		return { id, secret, type: t.name, redirectUri: t.def.redirectUri(id), source };
	}

	function readDevice() {
		if (!spec || !file) { return null; }
		let raw;
		try { raw = fs.readFileSync(file, "utf8"); } catch (e) { return null; }
		let j = null;
		try { j = JSON.parse(raw); } catch (e) { j = null; }
		const c = j && typeof j === "object" ? check(j, "device") : null;
		if (!c || c instanceof CloudError) {
			log.error(config.SERVICE_NAME + ": " + file + " holds no usable client; ignored");
			return null;
		}
		return c;
	}

	function current() { return readDevice() || imageClient(); }

	function forCreds(creds) {
		if (spec && creds && creds.clientId) {
			const c = check(creds, "account");
			if (!(c instanceof CloudError)) { return c; }
		}
		// No client of its own: the image's, placeholder or not (an old account, or a connector
		// without USER_CLIENT), so a refresh fails at the provider as it did before.
		return { id: config.CLIENT_ID, secret: isPlaceholder(config.CLIENT_SECRET) ? null : config.CLIENT_SECRET,
			type: null, redirectUri: config.REDIRECT_URI, source: "image" };
	}

	function needSpec() {
		if (!spec) { throw new CloudError("NOT_SUPPORTED", (config.DISPLAY_NAME || "This service") + " signs in with its own client only"); }
		if (!file) { throw new CloudError("NO_CLIENT_STORE", "no directory to keep the client in"); }
	}

	function set(args) {
		needSpec();
		const c = check(args || {}, "device");
		if (c instanceof CloudError) { throw c; }
		const body = JSON.stringify({ clientId: c.id, clientSecret: c.secret || undefined, clientType: c.type });
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = file + ".new";
		fs.writeFileSync(tmp, body, { mode: 0o600 });
		fs.renameSync(tmp, file);
		return c;
	}

	function clear() {
		needSpec();
		try { fs.unlinkSync(file); } catch (e) { if (!e || e.code !== "ENOENT") { throw e; } }
	}

	function credsFields(c) {
		if (!c || c.source === "image" || !c.type) { return {}; }
		const out = { clientId: c.id, clientType: c.type };
		if (c.secret) { out.clientSecret = c.secret; }
		return out;
	}

	function info() {
		if (!spec) { return { userClient: false }; }
		const c = current();
		return {
			userClient: true,
			configured: !!c,
			source: c ? c.source : null,
			clientId: c ? c.id : null,
			clientType: c ? c.type : null,
			redirectUri: c ? c.redirectUri : null,
			types: typeNames.map((n) => ({ name: n, label: spec.types[n].label || n, secret: !!spec.types[n].secret,
				// A redirect that does not depend on the client id can be shown before it is known.
				redirectUri: spec.types[n].fixedRedirectUri || null })),
			setup: spec.setup || null,
		};
	}

	return { current, forCreds, set, clear, info, credsFields, userClient: !!spec };
}

module.exports = { createClientStore, isPlaceholder, CLIENT_FILE: FILE };
