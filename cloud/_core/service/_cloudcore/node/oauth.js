/* oauth.js - OAuth2 authorization code + PKCE (S256), generic from the provider's Config.
 *
 *   const oauth = createOAuth({ config, http });
 *   oauth.authorizeUrl(state)         -> { url, codeVerifier } (+ clientId, redirectUri: user clients)
 *   await oauth.exchangeCode(code, codeVerifier, client?) -> { accessToken, refreshToken, expiresIn, tokenType }
 *   await oauth.refresh(refreshToken, creds?)  -> the same shape
 *   oauth.client()                     -> the client a sign-in uses now (see clients.js)
 *
 * Config keys, as _cloudcore/oauth2.js read them:
 *   AUTHORIZE_URL, TOKEN_URL, CLIENT_ID, REDIRECT_URI, SCOPE, STATE (the default state)
 *   CLIENT_SECRET     sent on the token calls only when set and not a PLACEHOLDER_..._SECRET
 *                     left by the build: a public PKCE client (Dropbox) has none.
 *   AUTHORIZE_EXTRA   appended to the authorize URL verbatim ("&token_access_type=offline" for
 *                     Dropbox, "&access_type=offline&prompt=consent" for Google)
 *   TOKEN_SEND_SCOPE  true: send scope on the token calls too (OneDrive); Google must not.
 *
 * The service exits while the user signs in on the web, so the verifier goes back to the caller
 * with the URL (getAuthorizeUrl) and comes back with the code (exchangeCode). The last one made
 * is also kept here, for a caller that does not carry it.
 * A token endpoint answer other than 200, or one without an access_token, is OAUTH_TOKEN_FAILED.
 *
 * With a client store (clients, for a Config with USER_CLIENT) the client is not Config's: a
 * sign-in takes the store's current one (NO_CLIENT without one, and the sign-in asks for it),
 * and a refresh the one the account's credentials name (refresh's creds), which got its tokens.
 */
"use strict";

const crypto = require("node:crypto");
const { CloudError } = require("./errors.js");

function hasSecret(config) {
	return typeof config.CLIENT_SECRET === "string" && config.CLIENT_SECRET !== "" &&
		config.CLIENT_SECRET.indexOf("PLACEHOLDER") !== 0;
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const challengeOf = (verifier) => b64url(crypto.createHash("sha256").update(verifier).digest());

// RFC 8628 device authorization grant type (TV and Limited-Input Devices).
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// Config's own client, for a connector without a client store.
function configClient(config) {
	return { id: config.CLIENT_ID, secret: hasSecret(config) ? config.CLIENT_SECRET : null, redirectUri: config.REDIRECT_URI };
}

function createOAuth({ config, http, random = (n) => crypto.randomBytes(n), clients = null }) {
	let lastVerifier = null;
	const userClient = !!(clients && clients.userClient);

	function client() {
		if (!userClient) { return configClient(config); }
		const c = clients.current();
		if (!c) {
			throw new CloudError("NO_CLIENT", (config.DISPLAY_NAME || "This service") +
				" needs an OAuth client of your own first (setClient)");
		}
		return c;
	}

	function authorizeUrl(state) {
		const c = client();
		const verifier = b64url(random(32));
		lastVerifier = verifier;
		const url = config.AUTHORIZE_URL +
			"?response_type=code" +
			"&client_id=" + encodeURIComponent(c.id) +
			"&redirect_uri=" + encodeURIComponent(c.redirectUri) +
			"&scope=" + encodeURIComponent(config.SCOPE) +
			"&code_challenge=" + encodeURIComponent(challengeOf(verifier)) +
			"&code_challenge_method=S256" +
			(config.AUTHORIZE_EXTRA || "") +
			"&state=" + encodeURIComponent(state || config.STATE || "cloud");
		return userClient ? { url, codeVerifier: verifier, clientId: c.id, redirectUri: c.redirectUri }
			: { url, codeVerifier: verifier };
	}

	async function postToken(c, params) {
		const form = { client_id: c.id };
		if (c.secret) { form.client_secret = c.secret; }
		if (config.TOKEN_SEND_SCOPE) { form.scope = config.SCOPE; }
		for (const [k, v] of Object.entries(params)) { if (v !== undefined && v !== null) { form[k] = v; } }
		const r = await http.request({ method: "POST", url: config.TOKEN_URL, form, errorCode: "OAUTH_TOKEN_FAILED",
			describe: (status, body) => "token endpoint answered HTTP " + status + tokenError(body) });
		let t = null;
		try { t = JSON.parse(r.text); } catch (e) { t = null; }
		if (r.status !== 200 || !t || typeof t !== "object" || !t.access_token) {
			throw new CloudError("OAUTH_TOKEN_FAILED", "token endpoint answered HTTP " + r.status + " without an access token",
				{ status: r.status });
		}
		return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresIn: t.expires_in, tokenType: t.token_type };
	}

	function exchangeCode(code, codeVerifier, c = client()) {
		const verifier = codeVerifier || lastVerifier;
		lastVerifier = null;
		return postToken(c, { grant_type: "authorization_code", code, redirect_uri: c.redirectUri, code_verifier: verifier });
	}

	function refresh(refreshToken, creds) {
		const c = userClient ? clients.forCreds(creds) : configClient(config);
		return postToken(c, { grant_type: "refresh_token", refresh_token: refreshToken });
	}

	// OAuth 2.0 for TV and Limited-Input Devices (RFC 8628). Where the sign-in browser cannot be
	// trusted (Google blocks its login in WAM's engine - "this browser may not be secure"), the
	// user authorises on another device: startDeviceCode() asks Google for a user_code and a
	// verification URL to show, then pollDeviceToken() polls the token endpoint until they approve.
	// The resulting tokens are an ordinary OAuth grant - the same credentials exchangeCode makes -
	// so the account and its file methods are unchanged. Needs a client of type "TV and Limited
	// Input devices" (its own secret) and Config.DEVICE_CODE_URL.
	async function startDeviceCode(scope) {
		if (!config.DEVICE_CODE_URL) {
			throw new CloudError("NO_DEVICE_FLOW", (config.DISPLAY_NAME || "This service") + " has no device-code endpoint");
		}
		const c = client();
		const r = await http.request({ method: "POST", url: config.DEVICE_CODE_URL,
			form: { client_id: c.id, scope: scope || config.SCOPE }, errorCode: "OAUTH_DEVICE_FAILED",
			describe: (status, body) => "device endpoint answered HTTP " + status + tokenError(body) });
		let t = null;
		try { t = JSON.parse(r.text); } catch (e) { t = null; }
		if (!t || typeof t !== "object" || !t.device_code || !t.user_code) {
			throw new CloudError("OAUTH_DEVICE_FAILED", "device endpoint answered HTTP " + r.status + " without a device code",
				{ status: r.status });
		}
		return {
			deviceCode: t.device_code,
			userCode: t.user_code,
			// RFC 8628 says verification_uri; Google answers verification_url.
			verificationUrl: t.verification_url || t.verification_uri || null,
			verificationUrlComplete: t.verification_url_complete || t.verification_uri_complete || null,
			interval: (typeof t.interval === "number" && t.interval > 0) ? t.interval : 5,
			expiresIn: (typeof t.expires_in === "number" && t.expires_in > 0) ? t.expires_in : 1800,
			client: c,
		};
	}

	// Poll once for the device grant. Returns a status rather than throwing on the expected waiting
	// replies (authorization_pending / slow_down arrive as a 4xx with an OAuth error body):
	//   { status: "ok", tokens }                 the user approved
	//   { status: "pending" | "slow_down" }      keep polling (slow_down: widen the interval)
	//   { status: "denied" | "expired" | "error", error }   stop
	async function pollDeviceToken(deviceCode, c = client()) {
		const form = { client_id: c.id, grant_type: DEVICE_GRANT, device_code: deviceCode };
		if (c.secret) { form.client_secret = c.secret; }
		const r = await http.request({ method: "POST", url: config.TOKEN_URL, form,
			// The waiting/terminal errors come back as 4xx; interpret the body instead of throwing.
			accept: [400, 401, 403, 428, 429], errorCode: "OAUTH_TOKEN_FAILED",
			describe: (status, body) => "token endpoint answered HTTP " + status + tokenError(body) });
		let t = null;
		try { t = JSON.parse(r.text); } catch (e) { t = null; }
		if (r.status === 200 && t && t.access_token) {
			return { status: "ok", tokens: { accessToken: t.access_token, refreshToken: t.refresh_token,
				expiresIn: t.expires_in, tokenType: t.token_type } };
		}
		const err = (t && typeof t.error === "string") ? t.error : ("http_" + r.status);
		if (err === "authorization_pending") { return { status: "pending" }; }
		if (err === "slow_down") { return { status: "slow_down" }; }
		if (err === "access_denied") { return { status: "denied", error: err }; }
		if (err === "expired_token") { return { status: "expired", error: err }; }
		return { status: "error", error: err };
	}

	return { authorizeUrl, exchangeCode, refresh, client, userClient, startDeviceCode, pollDeviceToken };
}

// The OAuth error code of a token endpoint's error body ("invalid_grant"), nothing else from it.
function tokenError(body) {
	try { const e = JSON.parse(body); return e && typeof e.error === "string" ? " (" + e.error.slice(0, 64) + ")" : ""; }
	catch (x) { return ""; }
}

module.exports = { createOAuth, hasSecret, challengeOf };
