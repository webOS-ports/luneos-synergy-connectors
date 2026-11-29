/* config.js - Google Drive (Drive API v3) OAuth2 + REST endpoints for the modern
 * connector. DOCUMENTS-only: Google Photos is NOT reachable headlessly (see
 * ../../recon/google-drive.md), so there is no PHOTO.UPLOAD provider here.
 *
 * Why each user brings their own OAuth client:
 *   - Browsing arbitrary Drive folders needs the RESTRICTED `drive` scope. An unverified
 *     app shows a "this app hasn't been verified" screen and is capped at 100 users for
 *     life. Public distribution would need Google's CASA/app verification.
 *   - Google's "Desktop app" client type STILL requires a client_secret on the token
 *     exchange (it treats it as non-confidential), so the user gives it with the client id.
 *     PKCE stays on too (Desktop supports both). An iOS-type client has no secret.
 *   - The app must be published ("In production", not "Testing"), or Google revokes its
 *     refresh tokens every 7 days.
 * The sign-in (cloud-auth) walks the user through making the client: USER_CLIENT.setup.
 */
/* The OAuth client: the user's own, given in the sign-in (USER_CLIENT below, kept by
 * _cloudcore/node/clients.js), as the Spotify sign-in takes the user's own developer app. One
 * client cannot serve every LuneOS user: Google caps an unverified app with the restricted drive
 * scope at 100 users, for life. A builder can still fill the PLACEHOLDER_GDRIVE_* values in
 * (meta-luneos cloud-synergy-connector.inc); that client is then used until the user gives one.
 * A plain file the build patches (sed on the PLACEHOLDER_ lines), read with require(). */

// Google's client ids: <project number>-<letters and digits>.apps.googleusercontent.com.
var GOOGLE_CLIENT_ID = /^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$/;
var LOOPBACK_REDIRECT = "http://localhost/gdrive/oauth2callback";
var Config = {
	// Not used by the service, which speaks HTTPS through node's own fetch (_cloudcore/node/
	// http.js). The on-device harness (tests/suites/cloud.py tls_reachable) still runs this curl
	// with this CA bundle to check the provider can be reached, so the keys stay.
	CURL:                 "/usr/bin/curl",
	CURL_LD_LIBRARY_PATH: "",
	CURL_CAINFO:          "/etc/ssl/certs/ca-certificates.crt",

	CLIENT_ID:     "PLACEHOLDER_GDRIVE_CLIENT_ID",       // TODO: Google Cloud "Desktop app" client
	// REQUIRED for Google (Desktop clients must send it on token exchange). Treated as
	// non-confidential by Google; it ships in the package. _cloudcore/node/oauth.js sends it
	// once the build has replaced the PLACEHOLDER sentinel.
	CLIENT_SECRET: "PLACEHOLDER_GDRIVE_CLIENT_SECRET",
	REDIRECT_URI:  LOOPBACK_REDIRECT,

	// OAuth2
	AUTHORIZE_URL: "https://accounts.google.com/o/oauth2/v2/auth",
	TOKEN_URL:     "https://oauth2.googleapis.com/token",

	// Drive API v3
	API_BASE:      "https://www.googleapis.com/drive/v3",         // /files, /about
	UPLOAD_BASE:   "https://www.googleapis.com/upload/drive/v3",  // /files?uploadType=media
	ROOT_FOLDER:   "root",                                        // Drive root alias id

	// Full drive access (RESTRICTED): browse + download + upload. Switch to
	// ".../auth/drive.readonly" for a lower-risk read-only build (breaks upload).
	SCOPE:         "https://www.googleapis.com/auth/drive",

	// --- DEVICE-CODE sign-in (OAuth 2.0 for TV and Limited-Input Devices, RFC 8628) ----
	// getAuthorizeUrl asks Google for a short code to show; the user approves it on another device
	// at google.com/device (a browser Google trusts, sidestepping WAM's blocked engine) and the
	// service polls for the tokens (pollDeviceAuth) - an ordinary OAuth grant, so adapter.js is
	// unchanged. The code (commands.js/oauth.js) is complete and tested (gdrive-device.test.js).
	//
	// OFF, because Google does NOT allow Drive browsing on the device flow. Its /device/code endpoint
	// rejects every broad Drive scope - drive, drive.readonly, drive.metadata.readonly, drive.appdata -
	// with "Invalid device flow scope" (verified against Google 2026-11-28). Only drive.file is
	// device-flow-eligible, and it reaches just the files the app itself created/opened, so it cannot
	// browse folders. The device flow allows a fixed scope allowlist (Google sign-in, youtube, ...)
	// that Drive's browsing scopes are not on; no client type or verification changes that. Kept
	// behind the flag for any future device-flow-eligible Google scope or another provider.
	DEVICE_CODE:     false,
	DEVICE_CODE_URL: "https://oauth2.googleapis.com/device/code",

	// --- EXPERIMENTAL cookie-session sign-in (cookieMode.js) ----------------------------
	// The default, because the registered-OAuth paths cannot sign in from scratch on LuneOS (the
	// loopback flow's consent and the device flow's Drive scope are both refused by Google). This
	// signs in by reading the user's own WAM Google session cookies (the login window's jar, off
	// disk) and calling Google's internal first-party Drive endpoints - no OAuth client. Read-only
	// (list + download); undocumented endpoints + ToS grey area. Only works where a Google session
	// already exists on disk. See cookieMode.js. (DEVICE_CODE and this both replace getAuthorizeUrl;
	// device-code wins if both are set.)
	COOKIE_SESSION: true,
	COOKIE_STORE:   "/var/lib/wam/Default/Cookies",   // the WAM profile's cookie db (one Default partition)
	COOKIE_HOST:    ".google.com",

	// --- _cloudcore generic wiring (read by _cloudcore/node) ----------------------------
	SERVICE_NAME:  "com.palm.service.gdrive",
	DISPLAY_NAME:  "Google Drive",          // exchangeCode username fallback
	STATE:         "gdrive",                 // OAuth `state` + Atlas result-key stem
	// Appended verbatim to the authorize URL. Google needs these to issue/re-issue a refresh
	// token; Google must NOT get scope on the token calls, so TOKEN_SEND_SCOPE stays off.
	AUTHORIZE_EXTRA:  "&access_type=offline&prompt=consent",
	TOKEN_SEND_SCOPE: false,
	// FILE_APP_IDS: the callers of the file methods (_cloudcore/node/commands.js). AUTH_APP_IDS
	// is kept for reference: getAuthorizeUrl is open (see commands.js).
	AUTH_APP_IDS:  ["com.palm.app.cloud-auth"],
	FILE_APP_IDS:  ["org.webosports.app.documents", "org.webosports.app.documents-*", "com.palm.stark.files.service"],

	// --- the user's own OAuth client (_cloudcore/node/clients.js) -----------------------
	USER_CLIENT: {
		types: {
			// Device-code flow (DEVICE_CODE): a "TV and Limited Input devices" client. There is no
			// redirect - the user approves on another device - but Google still issues it a secret,
			// which the token poll sends. First here, so it is the type the sign-in defaults to.
			tv: { label: "TV and Limited Input", secret: true,
				redirectUri: function () { return null; }, fixedRedirectUri: null },
			// What Google's docs give a native app: a loopback redirect, which needs no
			// registering, and a secret Google shows once, when the client is made.
			desktop: { label: "Desktop app", secret: true,
				redirectUri: function () { return LOOPBACK_REDIRECT; }, fixedRedirectUri: LOOPBACK_REDIRECT },
			// No secret: the redirect is the client id turned around, which WAM catches
			// where the engine aborts the load. Not yet tried against Google from LuneOS.
			ios: { label: "iOS (no secret)", secret: false,
				redirectUri: function (id) {
					return "com.googleusercontent.apps." + id.replace(/\.apps\.googleusercontent\.com$/, "") + ":/oauthredirect";
				} }
		},
		idPattern: GOOGLE_CLIENT_ID,
		// GOCSPX-... since 2022, 24 characters before; letters, digits, "-" and "_" either way.
		secretPattern: /^[A-Za-z0-9_-]{16,100}$/,
		// For the sign-in (cloud-auth), which knows nothing of Google.
		setup: {
			intro: "Google lets one unverified app be used by 100 people only, so Google Drive signs in " +
				"through a client of your own. It is free and takes a few minutes, here or on a computer, " +
				"signed in to Google:",
			steps: [
				{ text: "Make a project (any name).", button: "New Project",
					url: "https://console.cloud.google.com/projectcreate" },
				{ text: "Enable the Google Drive API in it.", button: "Drive API",
					url: "https://console.cloud.google.com/apis/library/drive.googleapis.com" },
				{ text: "Set up the sign-in screen: an app name and your e-mail address, audience External.",
					button: "Branding", url: "https://console.cloud.google.com/auth/branding" },
				{ text: "Under Audience, tap Publish app. Left in Testing, Google signs you out every 7 days.",
					button: "Audience", url: "https://console.cloud.google.com/auth/audience" },
				{ text: "Create a client of type TV and Limited Input devices and copy its client ID and secret " +
					"below. Google shows the secret only now; a lost one is replaced by adding a new secret to the client.",
					button: "New Client", url: "https://console.cloud.google.com/auth/clients/create" }
			],
			after: "Google then warns that it hasn't verified the app: it is yours, so tap Advanced and go on to it.",
			idHint: "123456789-abc....apps.googleusercontent.com",
			secretHint: "GOCSPX-...",
			// The console's page of a client names its id; a sign-in window that reaches it can
			// hand the id over (only for a client with no secret: closing the window there would
			// lose a secret Google shows once). No commas, white space or "=" (window features).
			clientPagePattern: "https://console[.]cloud[.]google[.]com/auth/clients/([0-9]+-[0-9a-z]+[.]apps[.]googleusercontent[.]com)"
		}
	}
};

if (typeof exports !== "undefined") { exports.Config = Config; }
