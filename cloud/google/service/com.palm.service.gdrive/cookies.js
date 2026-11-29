/* cookies.js - read a WAM/Chromium "Cookies" SQLite store and decrypt its values.
 *
 * PROTOTYPE for a possible Google Drive connector that signs in by the user's own Google web
 * session instead of a registered OAuth app. The idea: the user logs into Google in a WAM sign-in
 * window, and the service reads that window's cookie jar and calls Google's first-party Drive
 * endpoints with it. The session cookies Google needs (SID, HSID, SSID, __Secure-1PSID) are
 * HttpOnly, so page JS cannot read them and WAM exposes no cookie-read bridge; this reads them
 * from the on-disk store instead.
 *
 * It can do that WITHOUT a Chromium patch because the LuneOS engine's os_crypt has no keyring on
 * the device and falls back to the fixed "basic" scheme (chromium-port PORT-PLAN: a fixed-key
 * provider, "obfuscation, not real security", == --password-store=basic): every encrypted_value
 * is "v10" + AES-128-CBC(PKCS7(value)), the key PBKDF2-HMAC-SHA1("peanuts","saltysalt",1,16),
 * the IV sixteen spaces. All of that is parameterised below, since the port's own fixed-key
 * provider may use a different password, which is the one thing to confirm on-device.
 *
 *   const { readCookies, cookieHeader, sapisidAuth, DEFAULTS } = require("./cookies.js");
 *   const jar = readCookies("/path/to/Cookies", { host: ".google.com" });
 *   const header = cookieHeader(jar);                 // "SID=..; HSID=..; SAPISID=.."
 *   const auth = sapisidAuth(jar, "https://drive.google.com");  // Authorization header value
 *
 * This file does NOT reach the network and knows nothing of the Drive API; it only turns the
 * store into cookies. node:sqlite (Node 22, experimental) reads the file read-only.
 */
"use strict";

const crypto = require("node:crypto");

// The fixed "basic" scheme. password is the one value to confirm against the engine's os_crypt
// key provider; the rest are Chromium constants and do not change.
const DEFAULTS = {
	password: "peanuts",
	salt: "saltysalt",
	iterations: 1,
	keyLength: 16,       // AES-128
	ivByte: 0x20,        // sixteen spaces
};

// The AES key the store's values are encrypted with, derived once per read.
function deriveKey(opts) {
	return crypto.pbkdf2Sync(opts.password, opts.salt, opts.iterations, opts.keyLength, "sha1");
}

// One encrypted_value ("v10"+ciphertext) -> the raw plaintext BYTES, or null if it is not a
// scheme we know (so the caller can keep going past a value some other key wrote). The bytes may
// still carry a 32-byte domain-bind prefix (see stripDomainHash); readCookies removes it.
function decryptValue(buf, key, opts) {
	if (!buf || buf.length < 3) { return null; }
	const version = buf.subarray(0, 3).toString("latin1");
	if (version !== "v10") { return null; }   // v11 == keyring (no fixed key); not us
	const iv = Buffer.alloc(16, opts.ivByte);
	try {
		const d = crypto.createDecipheriv("aes-128-cbc", key, iv);
		d.setAutoPadding(true);   // Chromium pads PKCS7
		return Buffer.concat([d.update(buf.subarray(3)), d.final()]);
	} catch (e) {
		// A bad pad means the wrong key: say so rather than hand back rubbish.
		return null;
	}
}

// Newer Chromium (confirmed on LuneOS WAM, Chrome M158) prepends SHA-256(host_key) to the
// plaintext before encrypting, as an anti-injection bind: the on-disk plaintext is
// sha256(host_key) ++ value. Strip it when present (older M120 stores have no prefix). We know
// it is present the same way Chromium validates it: the first 32 bytes equal SHA-256(host_key).
// -> { value: string, bound: bool }.
function stripDomainHash(plain, hostKey) {
	if (plain.length >= 32) {
		const want = crypto.createHash("sha256").update(String(hostKey)).digest();
		if (plain.subarray(0, 32).equals(want)) {
			return { value: plain.subarray(32).toString("utf8"), bound: true };
		}
	}
	return { value: plain.toString("utf8"), bound: false };
}

// Read the store. opts.host filters by host_key suffix (".google.com" takes google.com and its
// subdomains); opts also carries the scheme overrides. -> [{ name, value, host, path, secure,
// httpOnly, encrypted, bound }], the cookies whose value we recovered (bound = the value carried
// a domain-bind hash that matched this host).
function readCookies(dbPath, opts = {}) {
	const o = Object.assign({}, DEFAULTS, opts);
	const key = deriveKey(o);
	// Required lazily so a host without node:sqlite still loads the module (tests check that).
	const { DatabaseSync } = require("node:sqlite");
	const db = new DatabaseSync(dbPath, { readOnly: true });
	let rows;
	try {
		rows = db.prepare("SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly FROM cookies").all();
	} finally {
		db.close();
	}
	const out = [];
	for (const r of rows) {
		const host = String(r.host_key || "");
		if (o.host && !hostMatches(host, o.host)) { continue; }
		let value = null, encrypted = false, bound = false;
		const enc = r.encrypted_value;
		if (enc && enc.length) {
			const plain = decryptValue(Buffer.isBuffer(enc) ? enc : Buffer.from(enc), key, o);
			if (plain !== null) {
				const s = stripDomainHash(plain, host);
				value = s.value; bound = s.bound;
			}
			encrypted = true;
		} else if (typeof r.value === "string" && r.value !== "") {
			value = r.value;   // a legacy unencrypted value
		}
		if (value === null) { continue; }
		out.push({ name: String(r.name), value, host, path: String(r.path || "/"),
			secure: !!r.is_secure, httpOnly: !!r.is_httponly, encrypted, bound });
	}
	return out;
}

// host_key ".google.com" or "drive.google.com" both match the filter ".google.com".
function hostMatches(host, filter) {
	const h = host.replace(/^\./, ""), f = filter.replace(/^\./, "");
	return h === f || h.endsWith("." + f);
}

// The Cookie request header for a jar: every cookie once, in store order. A later cookie of a
// name already seen (a host and a domain copy) does not displace the first.
function cookieHeader(jar) {
	const seen = new Set();
	const parts = [];
	for (const c of jar) {
		if (seen.has(c.name)) { continue; }
		seen.add(c.name);
		parts.push(c.name + "=" + c.value);
	}
	return parts.join("; ");
}

// Google's first-party Authorization header: SAPISIDHASH, and the 1P/3P variants its web app
// sends, each a SHA-1 of "<ts> <cookie> <origin>". The cookies, newest name first:
//   SAPISIDHASH     <- SAPISID (or APISID)
//   SAPISID1PHASH   <- __Secure-1PSAPISID (or SAPISID)
//   SAPISID3PHASH   <- __Secure-3PSAPISID (or SAPISID)
// Returns null when there is no SAPISID of any kind - then the session cannot sign the call.
function sapisidAuth(jar, origin, now = Date.now()) {
	const by = {};
	for (const c of jar) { by[c.name] = c.value; }
	const sapisid = by.SAPISID || by.APISID;
	if (!sapisid) { return null; }
	const ts = Math.floor(now / 1000);
	const sign = (cookie, label) => {
		if (!cookie) { return null; }
		const h = crypto.createHash("sha1").update(ts + " " + cookie + " " + origin).digest("hex");
		return label + " " + ts + "_" + h;
	};
	const parts = [
		sign(sapisid, "SAPISIDHASH"),
		sign(by["__Secure-1PSAPISID"] || sapisid, "SAPISID1PHASH"),
		sign(by["__Secure-3PSAPISID"] || sapisid, "SAPISID3PHASH"),
	].filter(Boolean);
	return parts.join(" ");
}

module.exports = { readCookies, decryptValue, stripDomainHash, deriveKey, cookieHeader, sapisidAuth, hostMatches, DEFAULTS };
