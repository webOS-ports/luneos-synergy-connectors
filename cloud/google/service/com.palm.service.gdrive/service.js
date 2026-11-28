/* service.js - com.palm.service.gdrive: Google Drive on _cloudcore/node.
 *
 * The launcher (run-js-service -> jsservicelauncher/bootstrap-node.js) requires this directory,
 * as it has a package.json, and calls run(). The methods are _cloudcore's generic ones
 * (getAuthorizeUrl, exchangeCode, checkCredentials, listFolder, downloadFile, uploadFile,
 * createFolder, moveItem, deleteItem) on adapter.js; the OAuth app and endpoints are in config.js.
 *
 * Google Drive is DOCUMENTS only (Google Photos is not reachable headlessly), and the old
 * service had no Photos methods. The core always adds upload and deletePhoto; here they answer
 * NOT_SUPPORTED, so a call fails as it did before instead of uploading into My Drive.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// On the device _cloudcore is installed next to the services (synergy-cloudcore); in the
// repository it is cloud/_core/service/_cloudcore.
const installed = path.join(__dirname, "../_cloudcore/node");
const core = require(fs.existsSync(installed) ? installed : path.join(__dirname, "../../../_core/service/_cloudcore/node"));

const adapter = require("./adapter.js");
const Config = require("./config.js").Config;
// Experimental cookie-session sign-in (see cookieMode.js); only loaded/used when COOKIE_SESSION.
const cookieMode = require("./cookieMode.js");

const notForDrive = (m) => ({ handler: async () => { throw core.notSupported("Google Drive has no " + m + " (DOCUMENTS only)"); } });

const service = core.connector({
	config: Config,
	errorCode: adapter.ERROR,
	describe: adapter.describe,
	adapter,
	// upload/deletePhoto: DOCUMENTS-only, always refused. With COOKIE_SESSION on, the cookie-mode
	// methods (getAuthorizeUrl/confirmSession/checkCredentials/listFolder/downloadFile + refused
	// writes) are Object.assign'd over the generic OAuth commands; with it off, the OAuth path
	// (adapter.js + oauth.js) is unchanged.
	methods: (deps) => {
		const extra = { upload: notForDrive("upload"), deletePhoto: notForDrive("deletePhoto") };
		if (Config.COOKIE_SESSION) { Object.assign(extra, cookieMode.createCookieMode(deps)); }
		return extra;
	},
});

module.exports = service;

if (require.main === module) { service.run(); }
