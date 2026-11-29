/* cookieMode.js - EXPERIMENTAL cookie-session sign-in for Google Drive.
 *
 * The committed path (service.js + adapter.js + oauth.js) signs in with the user's own OAuth
 * client and talks the official Drive API v3 with a Bearer token. That path is unchanged and is
 * the stable one. This module is the ALTERNATIVE, gated on Config.COOKIE_SESSION: the user signs
 * into Google in a normal WAM window, and the service reads that window's cookie jar off disk
 * (cookies.js) and calls Google's first-party internal Drive endpoints with it (drive.js) - no
 * OAuth client, no registered app. It was reverse-engineered from the Drive web app's own traffic
 * and PROVEN end-to-end on-device (list + download), but it rides undocumented endpoints and is a
 * clearer ToS grey area, so it is read-only (list + download) and kept behind the flag.
 *
 * It replaces, via service.js's methods factory (Object.assign over the generic commands):
 *   getAuthorizeUrl -> { cookieSignIn, url, successPrefix }   (cloud-auth opens url, watches for
 *                      the post-login redirect to successPrefix, then calls confirmSession)
 *   confirmSession  -> validates the on-disk session and returns the account's stored creds
 *                      ({ mode:"cookie", authUser, email }); the template validator points here
 *   checkCredentials-> re-validates the session (onCredentialsChanged)
 *   listFolder / downloadFile -> via the cookie jar; writes/edits answer NOT_SUPPORTED
 *
 * Test seams on Config (undefined in production): COOKIE_REQUEST (an HTTP transport for discover +
 * the Drive calls), COOKIE_STORE (the cookie db path). The decrypt path (cookies.js) runs for real.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const Cookies = require("./cookies.js");
const Drive = require("./drive.js");

// The runtime (CloudError / notSupported / missingArgs), resolved the way service.js resolves it:
// installed next to the services on the device, in the tree under cloud/_core otherwise.
const installed = path.join(__dirname, "../_cloudcore/node");
const core = require(fs.existsSync(installed) ? installed : path.join(__dirname, "../../../_core/service/_cloudcore/node"));
const { CloudError, notSupported, missingArgs } = core;

const SECOND = 1000;
const TIMEOUTS = { account: 60 * SECOND, list: 120 * SECOND, transfer: 600 * SECOND };

const ACCOUNTS = "luna://com.palm.service.accounts/";
const DRIVE_ORIGIN = "https://drive.google.com";

// A drive.js listing record -> the listFolder entry shape commands.js hands back (id, type, name,
// size as a string, modified, path, mimeType, googleDoc).
function toEntry(f) {
	return {
		id: f.id,
		type: f.isFolder ? "folder" : "file",
		name: f.name,
		size: (f.size === null || f.size === undefined) ? undefined : String(f.size),
		modified: f.modified || undefined,
		path: f.id,
		mimeType: f.mimeType,
		googleDoc: !f.isFolder && Drive.isNativeDoc(f.mimeType),
	};
}

// deps: the connector's { config, log, call }. The cookies/drive modules and the HTTP transport
// are taken from Config test seams when present, else the real ones.
function createCookieMode(deps) {
	const config = deps.config;
	const log = deps.log || console;
	const call = deps.call;
	const FILE = config.FILE_APP_IDS || [];
	const store = config.COOKIE_STORE || "/var/lib/wam/Default/Cookies";
	const host = config.COOKIE_HOST || ".google.com";
	const request = config.COOKIE_REQUEST || null;         // test seam; null -> drive.js uses node https
	const signInUrl = config.SIGNIN_URL ||
		"https://accounts.google.com/ServiceLogin?continue=" + encodeURIComponent(DRIVE_ORIGIN + "/");
	const successPrefix = config.SIGNIN_SUCCESS_PREFIX || (DRIVE_ORIGIN + "/");

	let discovered = null;   // cached { apiKey, clientVersion } for the life of the process

	function readJar() {
		let jar;
		try { jar = Cookies.readCookies(store, { host }); }
		catch (e) { throw new CloudError("NO_SESSION", "could not read the Google cookie store: " + ((e && e.message) || e)); }
		if (!jar || !jar.length || !Cookies.sapisidAuth(jar, DRIVE_ORIGIN)) {
			throw new CloudError("NOT_SIGNED_IN", "no Google session in the cookie store; sign in to Google first");
		}
		return jar;
	}

	async function discoverOnce(jar, force) {
		if (!discovered || force) {
			const d = await Drive.discover(jar, request ? { request } : {});
			if (!d || !d.apiKey) { throw new CloudError("NO_DRIVE_KEY", "could not read the Drive web key; open Drive once and retry"); }
			discovered = d;
		}
		return discovered;
	}

	async function makeDrive(authUser) {
		const jar = readJar();
		const { apiKey, clientVersion } = await discoverOnce(jar);
		const opts = { jar, apiKey, clientVersion, authUser: authUser || 0 };
		if (request) { opts.request = request; }
		return Drive.createDrive(opts);
	}

	// Run fn(d) with a Drive client; on a likely stale-key error (the dated client-version/key
	// rotate), rediscover once and retry.
	async function withDrive(authUser, fn) {
		try { return await fn(await makeDrive(authUser)); }
		catch (e) {
			const msg = String((e && e.message) || "");
			if (discovered && /\b(400|403)\b|blocked|Invalid/.test(msg)) {
				discovered = null;
				return fn(await makeDrive(authUser));
			}
			throw e;
		}
	}

	// email + displayName from v2internal /about (best effort; the account is still created without).
	async function aboutUser(d) {
		try {
			const url = d.url("/about", { fields: "user(emailAddress,displayName)" });
			const res = await (request || Drive.httpsRequest)("GET", url, d.headers());
			if (res && res.status === 200) {
				const user = (Drive.parseJson(res.body) || {}).user || {};
				return { email: user.emailAddress || null, displayName: user.displayName || null };
			}
		} catch (e) { if (log.error) { log.error("gdrive cookie about: " + ((e && e.message) || e)); } }
		return { email: null, displayName: null };
	}

	// Which signed-in account index this request is for. Cookie creds carry authUser; the cookies
	// themselves are shared on disk, so this only selects the account, and defaults to 0.
	async function resolveAuthUser(p) {
		const inline = p && p.credentials && p.credentials.common;
		if (inline && inline.authUser !== undefined) { return inline.authUser || 0; }
		if (p && p.accountId && call) {
			try {
				const r = await call(ACCOUNTS + "readCredentials", { accountId: p.accountId, name: "common" });
				let c = (r && r.credentials) || r || {};
				if (c && c.common) { c = c.common; }
				return (c && c.authUser) || 0;
			} catch (e) { /* fall through to 0 */ }
		}
		return 0;
	}

	function writeTo(dest, bytes) {
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, bytes);
	}

	// Right after a fresh sign-in, Chromium has not necessarily flushed the new session cookies
	// from the network service to the on-disk store yet, so the first read can miss them
	// (NOT_SIGNED_IN) even though the login succeeded. cloud-auth calls confirmSession the moment
	// Google redirects to the success URL, which is exactly when that race bites, so poll the
	// store briefly until the session reads before giving up. Overridable for tests.
	const SESSION_WAIT_MS = (config.COOKIE_SESSION_WAIT_MS !== undefined) ? config.COOKIE_SESSION_WAIT_MS : 10000;
	const SESSION_POLL_MS = (config.COOKIE_SESSION_POLL_MS !== undefined) ? config.COOKIE_SESSION_POLL_MS : 700;

	const sessionPending = (e) => e && (e.errorCode === "NOT_SIGNED_IN" || e.errorCode === "NO_SESSION");

	// withDrive(authUser, fn), but while the session has not landed on disk yet keep retrying
	// until SESSION_WAIT_MS elapses. A genuine "not signed in" just costs that wait before failing.
	async function awaitSession(authUser, fn) {
		const deadline = Date.now() + SESSION_WAIT_MS;
		for (;;) {
			try { return await withDrive(authUser, fn); }
			catch (e) {
				if (sessionPending(e) && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, SESSION_POLL_MS));
					continue;
				}
				throw e;
			}
		}
	}

	const unsupported = (what) => ({ allow: FILE, timeoutMs: TIMEOUTS.list,
		handler: async () => { throw notSupported(what + " is not available over the cookie session (read-only)"); } });

	return {
		// In cookie mode there is no OAuth client to make, so tell cloud-auth not to show the
		// client-setup UI (its clientInfo short-circuits on userClient:false). This overrides the
		// generic getClientInfo that Config.USER_CLIENT would otherwise answer with userClient:true.
		getClientInfo: { timeoutMs: TIMEOUTS.account, handler: async () => ({ userClient: false }) },

		// cloud-auth asks for this first. The cookieSignIn flag tells it to open a plain Google
		// login (not an OAuth consent) and, on the post-login redirect to successPrefix, to call
		// confirmSession instead of exchangeCode.
		getAuthorizeUrl: { timeoutMs: TIMEOUTS.account, handler: async () => ({
			cookieSignIn: true, url: signInUrl, successPrefix,
		}) },

		// The account validator: prove the on-disk session works (discover + a one-item listing)
		// and return the creds Accounts stores. No token - the "credentials" are just which account.
		confirmSession: { timeoutMs: TIMEOUTS.account, handler: async (p) => {
			const authUser = (p && p.authUser) || 0;
			const who = await awaitSession(authUser, async (d) => {
				await d.listFiles({ parent: "root", pageSize: 1 });
				return aboutUser(d);
			});
			return {
				username: who.email || config.DISPLAY_NAME || "Google Drive",
				alias: who.displayName || undefined,
				credentials: { common: { mode: "cookie", authUser, email: who.email || undefined } },
			};
		} },

		// onCredentialsChanged: is the session still good.
		checkCredentials: { timeoutMs: TIMEOUTS.account, handler: async (p) => {
			const common = (p.credentials && p.credentials.common) || {};
			const authUser = common.authUser || 0;
			const who = await withDrive(authUser, async (d) => {
				await d.listFiles({ parent: "root", pageSize: 1 });
				return aboutUser(d);
			});
			return { username: who.email || common.email, displayName: who.displayName };
		} },

		listFolder: { allow: FILE, timeoutMs: TIMEOUTS.list, handler: async (p) => {
			const authUser = await resolveAuthUser(p);
			const folderId = p.folderId || p.path || "root";
			const entries = await withDrive(authUser, async (d) => {
				const out = [];
				let token = null;
				do {
					const r = await d.listFiles({ parent: folderId, pageToken: token });
					for (const f of (r.files || [])) { out.push(toEntry(f)); }
					token = r.nextPageToken || null;
				} while (token);
				return out;
			});
			return { entries };
		} },

		downloadFile: { allow: FILE, timeoutMs: TIMEOUTS.transfer, handler: async (p) => {
			const fileId = p.fileId || p.path || p.dropboxPath;
			if (!fileId || !p.localPath) { throw missingArgs("need fileId and localPath"); }
			const authUser = await resolveAuthUser(p);
			// fetchContent is the one entry point: binary files download from the content host,
			// Google-native docs export to Office format. It returns { bytes, mimeType, name }.
			const got = await withDrive(authUser, async (d) => {
				const item = await d.getFile(fileId);
				return d.fetchContent(item, { exportMime: p.exportMime || undefined });
			});
			writeTo(p.localPath, got.bytes);
			return { path: p.localPath };
		} },

		// Writes/edits are not reverse-engineered (and are a worse ToS risk): refuse cleanly rather
		// than fall through to the OAuth handlers, which have no token here.
		uploadFile: unsupported("upload"),
		createFolder: unsupported("createFolder"),
		moveItem: unsupported("moveItem"),
		deleteItem: unsupported("deleteItem"),
	};
}

module.exports = { createCookieMode, toEntry, TIMEOUTS };
