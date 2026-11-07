/* config.js - Yandex Disk OAuth2 + REST endpoints for the modern connector.
 *
 * Yandex Disk is PATH-BASED like Dropbox: a resource is addressed by a real path
 * ("disk:/Documents/foo.docx"), not an opaque item id. So this connector is a close
 * clone of the Dropbox one, with Yandex's identity platform bolted on.
 *
 * REGISTER a free app at https://oauth.yandex.com/client/new :
 *   - Platform: "Web services" (a confidential client with a secret) is fine here -
 *     Yandex has no strict public-client rule, so we ship CLIENT_ID + CLIENT_SECRET.
 *   - Redirect URI: add REDIRECT_URI below verbatim.
 *   - Permissions (scopes): Yandex.Disk REST API -> read + write + info, and
 *     "Access to email address" + "Access to username, ..." (login:email / login:info)
 *     so exchangeCode can fetch the account email for the `username`.
 * Paste the app ID + secret into CLIENT_ID / CLIENT_SECRET. PKCE is also sent (S256),
 * so a build MAY run as a public client (leave CLIENT_SECRET as the placeholder and it
 * is never sent - see _cloudcore/node/oauth.js hasSecret).
 */
/* The OAuth app's credentials are not kept here. The build fills the PLACEHOLDER_YANDEX_*
 * values in from YANDEX_CLIENT_ID / YANDEX_CLIENT_SECRET (meta-luneos
 * cloud-synergy-connector.inc); a package built without them cannot sign in. */
var Config = {
	// Not used by the service, which speaks HTTPS through node's own fetch (_cloudcore/node/
	// http.js). The on-device harness (tests/suites/cloud.py tls_reachable) still runs this curl
	// with this CA bundle to check the provider can be reached, so the keys stay.
	CURL:                 "/usr/bin/curl",
	CURL_LD_LIBRARY_PATH: "",
	CURL_CAINFO:          "/etc/ssl/certs/ca-certificates.crt",

	CLIENT_ID:     "PLACEHOLDER_YANDEX_CLIENT_ID", // from the build, see config.js header
	// Yandex is a confidential client: the secret IS sent on the token exchange/refresh.
	// If a build wants a pure public (PKCE-only) client, leave this placeholder and
	// _cloudcore/node/oauth.js never sends a secret (it also sends an S256 code_challenge).
	CLIENT_SECRET: "PLACEHOLDER_YANDEX_CLIENT_SECRET", // from the build, see config.js header
	REDIRECT_URI:  "http://localhost/yandex/oauth2callback",

	// Yandex OAuth2 (id.yandex / oauth.yandex.com)
	AUTHORIZE_URL: "https://oauth.yandex.com/authorize",
	TOKEN_URL:     "https://oauth.yandex.com/token",

	// Yandex Disk REST API. Every request sends "Authorization: OAuth <access_token>".
	API_BASE:      "https://cloud-api.yandex.net/v1/disk",   // /resources, /resources/download, /resources/upload
	// Account identity for `username` (email) - needs the login:email/login:info scopes.
	LOGIN_INFO_URL: "https://login.yandex.ru/info?format=json",

	ROOT_PATH:     "disk:/",   // Disk root; "/" and "" normalise to this
	LIST_LIMIT:    200,        // resources?limit= (the adapter pages with &offset=)

	// Photos (PHOTO.UPLOAD) role: the album surfaced to the Photos app. resolvePhotoAlbum
	// prefers Yandex's own camera-uploads folder (system_folders.photostream) when it exists,
	// and only falls back to this named folder (created on device->cloud upload) otherwise.
	PHOTO_ALBUM_NAME: "Pictures",

	// Previews: the listing's preview links at PREVIEW_SIZE (XXL: 1024 px on the longest side,
	// the photo's own shape), which need the token, so they are fetched to PHOTO_TMP_DIR here,
	// for at most PHOTO_FETCH_BUDGET_MS a listing, and only from PREVIEW_HOST_RE hosts.
	PREVIEW_SIZE:     "XXL",
	PREVIEW_HOST_RE:  /(^|\.)yandex\.(ru|net|com)$/i,
	PHOTO_TMP_DIR:    "/media/internal/.yandex-previews",
	PHOTO_FETCH_BUDGET_MS: 240000,

	// Space-separated. disk.read/write/info = files; login:email/info = account identity.
	SCOPE:         "cloud_api:disk.read cloud_api:disk.write cloud_api:disk.info login:email login:info",

	// --- _cloudcore generic wiring (read by _cloudcore/node) ----------------------------
	SERVICE_NAME:  "com.palm.service.yandexdisk",
	// Photos listings: how many requests (a link per photo, a count per folder) go at once.
	CONCURRENCY: 4,
	DISPLAY_NAME:  "Yandex Disk",
	STATE:         "yandex",
	ROOT_FOLDER:   "disk:/",                  // generic commands' default folderId (= ROOT_PATH)
	AUTHORIZE_EXTRA:  "&force_confirm=yes",   // Yandex: force the consent screen
	TOKEN_SEND_SCOPE: false,                  // Yandex derives scope from the grant
	AUTH_APP_IDS:  ["com.palm.app.cloud-auth"],
	FILE_APP_IDS:  ["org.webosports.app.documents", "org.webosports.app.documents-*", "com.palm.stark.files.service"]
};

if (typeof exports !== "undefined") { exports.Config = Config; }
