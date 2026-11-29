/*global enyo, console, window */
/*
 * CloudAuth - GENERIC customUI account validator for every _cloudcore connector. ONE app
 * replaces the per-provider *-auth apps (gdrive-auth / dropbox-auth / boxnet-auth /
 * yandexdisk-auth), also covers pCloud. It knows nothing provider-specific; it derives
 * everything from the account template handed in via enyo.windowParams:
 *   - service URI    <- template.validator.address ("palm://com.palm.service.X/exchangeCode")
 *   - redirect prefix<- the redirect_uri embedded in the authorize URL getAuthorizeUrl returns
 *   - window title   <- template.loc_name
 *
 * Flow: the legacy system webview can't render a modern OAuth page (device OpenSSL-0.9.8k), so
 * the sign-in page is hosted in an embedded Atlas WebView (enyo.BasicWebView with its plugin
 * mime swapped to application/x-atlas-browser -> BrowserServer-atlas = WPE + modern TLS 1.3),
 * INLINE here (no separate card). We get the authorize URL + PKCE verifier from the service,
 * navigate the embedded WebView to it (atlas-simple viewport), and watch its navigation events
 * for the provider's redirect_uri (?code=...). We then hand the code (+ PKCE verifier, + any
 * region hints) to the service's exchangeCode and return { returnValue, credentials, template }.
 *
 * REDIRECT CAPTURE: cloud redirect_uris are NOT the msauth.* native scheme (they are per-provider
 * http/https/custom URIs), so the engine's native-scheme oauthRedirect hook (msauth only) does not
 * fire for them. Instead we capture in JS from the WebView's onUrlRedirected / onPageTitleChanged
 * events (URL starts with the redirect prefix) -- exactly what the old Atlas sign-in CARD did in
 * BrowserApp.checkOAuthRedirect. The engineOAuthRedirect() actionData path is also wired for any
 * provider that ever uses a custom (msauth-like) scheme.
 *
 * THE USER'S OWN CLIENT: a service whose users bring their own OAuth client (Google Drive: Google
 * caps an unverified app with the restricted drive scope at 100 users) answers getClientInfo with
 * userClient:true. While it has no client, this card asks for one first: the provider's steps,
 * each with a button that opens its console page, and fields for the client id (and secret) ->
 * setClient, then the sign-in. Everything provider-specific comes from the service (setup).
 * A service without getClientInfo fails the call, and the card is as it always was.
 */

// --- Atlas engine embed (inline OAuth2 sign-in) ------------------------------
// Swap enyo.BasicWebView's plugin mime to application/x-atlas-browser so it routes to
// BrowserServer-atlas (WPE, modern WebKit/TLS). actionData("oauthRedirect") (fired by the engine
// for native-scheme redirects) is routed up the owner chain to the validator's engineOAuthRedirect.
// Only applies where the NPAPI plugin exists (legacy webOS). LuneOS has no plugin to re-point and
// hosts the sign-in page in a window.open()ed WAM window instead — see oauthWindow.js and
// startEmbeddedAuth() below.
(function () {
	function patch() {
		if (window.OAuthWindow && !window.OAuthWindow.hasPluginWebView()) { return true; }
		if (!(window.enyo && enyo.BasicWebView && enyo.BasicWebView.prototype)) { return false; }
		if (enyo.BasicWebView.prototype.__atlasPatched) { return true; }
		enyo.BasicWebView.prototype.__atlasPatched = true;
		var origCreate = enyo.BasicWebView.prototype.create;
		enyo.BasicWebView.prototype.create = function () {
			origCreate.apply(this, arguments);
			this.domAttributes.type = "application/x-atlas-browser";
		};
		enyo.BasicWebView.prototype.actionData = function (dataType, data) {
			if (dataType === "oauthRedirect" && data) {
				var c = this, n = 0;
				while (c && n < 12) {
					if (typeof c.engineOAuthRedirect === "function") { c.engineOAuthRedirect(data); break; }
					c = c.owner || c.parent || c.container; n++;
				}
			}
		};
		return true;
	}
	if (!patch() && window.enyo) {
		var t = setInterval(function () { if (patch()) { clearInterval(t); } }, 50);
	}
})();

enyo.kind({
	name: "CloudAuth",
	kind: enyo.VFlexBox,

	components: [
		{ kind: "Toolbar", className: "enyo-toolbar-light accounts-header", pack: "center", components: [
			// Provider icon, shown next to the title to match the IM (AIM/Telegram) add-account
			// header. Hidden until create() resolves the icon from the template.
			{ kind: "Image", name: "headerIcon", className: "accounts-header-icon", showing: false },
			{ kind: "Control", name: "title", content: "Sign In" }
		]},
		// svc.service is set at runtime from the template (see create()).
		{ name: "svc", kind: "PalmService", onFailure: "svcFailure" },
		// Entry view (instructions + Sign In). Hidden while the inline OAuth webview is showing.
		{ name: "entryView", kind: "Scroller", flex: 1, components: [
			{ className: "box-center", components: [
				{ name: "status", className: "accounts-body-text", style: "padding:16px; line-height:1.4;", allowHtml: true,
					content: "Tap Sign In to sign in right here. After you approve access, you'll be returned automatically." },
				// The user's own OAuth client, asked for before the sign-in (showClientSetup).
				{ name: "clientSetup", showing: false, components: [
					{ name: "setupSteps" },
					{ name: "setupAfter", className: "accounts-body-text", style: "padding:4px 16px 8px; line-height:1.4;" },
					{ name: "clientTypeButton", kind: "Button", className: "accounts-btn", onclick: "toggleClientType" },
					{ kind: "RowGroup", caption: "CLIENT ID", className: "accounts-group", components: [
						{ kind: "Input", name: "clientId", spellcheck: false, autocorrect: false, autoWordComplete: false,
						  autoCapitalize: "lowercase" }
					]},
					{ name: "secretGroup", kind: "RowGroup", caption: "CLIENT SECRET", className: "accounts-group", components: [
						{ kind: "Input", name: "clientSecret", spellcheck: false, autocorrect: false, autoWordComplete: false,
						  autoCapitalize: "none" }
					]}
				]},
				{ name: "errorBox", showing: false, className: "error-box", style: "padding:8px 16px;", components: [
					{ name: "errorMessage", className: "enyo-text-error" }
				]},
				{ name: "changeClientButton", kind: "Button", showing: false, className: "accounts-btn", onclick: "changeClient" }
			]}
		]},
		// Inline OAuth2 sign-in view. The Atlas-routed WebView is created lazily in performSignIn().
		{ name: "oauthBox", kind: "VFlexBox", flex: 1, showing: false, components: [
			// Thin page-load progress bar (like the Atlas browser's), driven by the WebView's
			// onLoadProgress; the page load has no other indicator and takes ~10s.
			{ name: "oauthProgressWrap", style: "height:3px; background:transparent;", components: [
				{ name: "oauthProgress", style: "height:3px; width:0%; background:#3b82f6;" +
					" -webkit-transition:width 0.25s ease-out;" }
			]},
			{ name: "oauthStatus", className: "accounts-body-text", style: "padding:8px 16px; line-height:1.3;",
				content: "Loading sign-in…" }
		]},
		{ kind: "Toolbar", className: "enyo-toolbar-light", components: [
			{ name: "signInButton", kind: "Button", caption: "Sign In", className: "enyo-button-dark accounts-btn", onclick: "performSignIn" },
			{ kind: "Button", caption: "Cancel", className: "accounts-toolbar-btn", onclick: "cancel" }
		]},
		{ name: "xresult", kind: "enyo.CrossAppResult" }
	],

	create: function () {
		this.inherited(arguments);
		this.done = false;
		this.params = enyo.windowParams || {};
		var tmpl = this.params.template || {};
		// Service URI from the template validator address ("palm://com.palm.service.X/exchangeCode").
		var addr = (tmpl.validator && tmpl.validator.address) || "";
		this.serviceUri = addr.replace(/exchangeCode\/*$/, "");
		// Re-auth (mode:"modify") passes the existing ACCOUNT but NO template, so there's no
		// validator.address. Derive the service from the account's capability-provider implementation
		// ("palm://com.palm.service.X/") instead, so re-authenticating a broken account still works.
		if (!this.serviceUri && this.params.account && this.params.account.capabilityProviders) {
			var cps = this.params.account.capabilityProviders;
			for (var i = 0; i < cps.length; i++) {
				if (cps[i] && cps[i].implementation) { this.serviceUri = cps[i].implementation; break; }
			}
		}
		if (this.serviceUri && this.serviceUri.charAt(this.serviceUri.length - 1) !== "/") {
			this.serviceUri += "/";
		}
		if (this.serviceUri) { this.$.svc.setService(this.serviceUri); }
		// Header reads "Sign In" (matching the IM/AIM add-account header); the provider is identified
		// by the icon, so we don't overwrite the title with the service name.
		// Header icon: the framework hands us an ALREADY-ABSOLUTE icon path in the template
		// (e.g. /usr/palm/public/accounts/com.palm.gdrive/images/gdrive-48x48.png), reachable under
		// the app's file:// origin, so use it directly. Re-auth (modify) passes no template -> stays hidden.
		var iconPath = tmpl.icon && (tmpl.icon.loc_48x48 || tmpl.icon.loc_32x32);
		if (iconPath) {
			this.$.headerIcon.setSrc(iconPath);
			this.$.headerIcon.setShowing(true);
		}
		this.log("cloud-auth: launched for " + ((this.params.template && this.params.template.templateId) || "(no template)") +
			(this.params.account ? ", an existing account" : ""));
		this.log("cloud-auth: serviceUri=" + (this.serviceUri || "(none)"));
		this.displayName = tmpl.loc_name || "";
		if (this.serviceUri) {
			this.$.svc.call({}, { method: "getClientInfo", onSuccess: "clientInfo", onFailure: "noClientInfo" });
		}
	},

	// --- the user's own OAuth client -------------------------------------------
	clientInfo: function (inSender, r) {
		if (!r || !r.userClient || this.done) { return; }
		this._client = r;
		this._setup = r.setup || {};
		if (!r.configured) { this.showClientSetup(); return; }
		this.showClientSummary();
	},

	// A service that does not take a client of the user's (all but Google Drive): as before.
	noClientInfo: function () {},

	showClientSummary: function () {
		var r = this._client || {};
		this.$.changeClientButton.setCaption(r.source === "device" ? "Use a Different Client" : "Use a Client of Your Own");
		this.$.changeClientButton.setShowing(true);
		if (r.source === "device" && r.clientId) {
			this.setStatus("Signs in through your own client " + this.shortId(r.clientId) +
				". Tap Sign In; you'll be returned here automatically.");
		}
	},

	// The start of a client id, enough to tell two apart: "123456789-abcd…".
	shortId: function (id) {
		id = String(id || "");
		var cut = id.indexOf(".");
		var head = cut > 0 ? id.substring(0, cut) : id;
		return head.length > 16 ? head.substring(0, 16) + "\u2026" : head;
	},

	clientTypes: function () { return (this._client && this._client.types) || []; },

	clientType: function () {
		var types = this.clientTypes(), i;
		for (i = 0; i < types.length; i++) { if (types[i].name === this._clientType) { return types[i]; } }
		return types[0] || { name: undefined, secret: false };
	},

	showClientSetup: function () {
		var setup = this._setup || {}, steps = setup.steps || [], i;
		this._setupMode = true;
		if (!this._clientType) { this._clientType = (this.clientType() || {}).name; }
		this.setStatus(this.escape(setup.intro || "Sign-in needs an OAuth client of your own:"));
		if (!this._stepsBuilt) {
			this._stepsBuilt = true;
			for (i = 0; i < steps.length; i++) {
				this.$.setupSteps.createComponent({ className: "accounts-body-text", style: "padding:4px 16px; line-height:1.4;",
					content: (i + 1) + ". " + (steps[i].text || "") }, { owner: this });
				if (steps[i].url) {
					this.$.setupSteps.createComponent({ kind: "Button", caption: steps[i].button || "Open",
						className: "accounts-btn", stepIndex: i, onclick: "openStep" }, { owner: this });
				}
			}
			this.$.setupSteps.render();
		}
		this.$.setupAfter.setContent(setup.after || "");
		this.$.clientId.setHint(setup.idHint || "");
		this.$.clientSecret.setHint(setup.secretHint || "");
		var c = this._client || {};
		this.$.clientId.setValue(c.source === "device" ? (c.clientId || "") : "");
		this.$.clientSecret.setValue("");
		this.showClientType();
		this.$.changeClientButton.setShowing(false);
		this.$.clientSetup.setShowing(true);
		this.$.signInButton.setCaption("Save and Sign In");
		this.$.signInButton.setDisabled(false);
	},

	// The type the client is made as (Google: Desktop app, or iOS with no secret).
	showClientType: function () {
		var types = this.clientTypes(), t = this.clientType(), other = null, i;
		for (i = 0; i < types.length; i++) { if (types[i].name !== t.name) { other = types[i]; break; } }
		this.$.secretGroup.setShowing(!!t.secret);
		this.$.clientTypeButton.setShowing(!!other);
		if (other) { this.$.clientTypeButton.setCaption("My client is " + (other.label || other.name) + " instead"); }
	},

	toggleClientType: function () {
		var types = this.clientTypes(), t = this.clientType(), i;
		for (i = 0; i < types.length; i++) {
			if (types[i].name !== t.name) { this._clientType = types[i].name; break; }
		}
		this.showClientType();
	},

	changeClient: function () {
		this.showError("");
		this.showClientSetup();
	},

	// A console page, in a window of its own for as long as the user needs. Only where no secret
	// is shown there can the window be closed by itself on the new client's page (the client id
	// in its address): Google shows a Desktop client's secret once, on the page it would close.
	openStep: function (inSender) {
		var step = ((this._setup || {}).steps || [])[inSender.stepIndex];
		if (!step || !step.url) { return; }
		var pattern = (this._setup || {}).clientPagePattern;
		var watch = !this.clientType().secret && pattern && inSender.stepIndex === ((this._setup.steps || []).length - 1);
		if (this._consoleWindow) { try { this._consoleWindow.close(); } catch (e) {} this._consoleWindow = null; }
		if (watch && window.OAuthWindow && !window.OAuthWindow.hasPluginWebView()) {
			var self = this;
			this._consoleWindow = window.OAuthWindow.open({
				url: step.url, name: "clientConsole", timeoutMs: 30 * 60000, redirectPattern: pattern,
				onRedirect: function (u) { self._consoleWindow = null; self.takeClientPage(u, pattern); },
				onError: function () { self._consoleWindow = null; }
			});
			return;
		}
		try { this._consoleWindow = window.open(step.url, "clientConsole"); } catch (e2) { this._consoleWindow = null; }
	},

	// The client id from the address of its console page: filled in, and with no secret to
	// give, saved and signed in with at once.
	takeClientPage: function (u, pattern) {
		var m = null;
		try { m = new RegExp("^(?:" + pattern + ")", "i").exec(u || ""); } catch (e) { m = null; }
		if (!m || !m[1]) { return; }
		this.$.clientId.setValue(m[1].toLowerCase());
		if (!this.clientType().secret) { this.saveClient(); }
	},

	saveClient: function () {
		var t = this.clientType();
		var args = { clientId: this.trim(this.$.clientId.getValue()), clientType: t.name };
		if (t.secret) { args.clientSecret = this.trim(this.$.clientSecret.getValue()); }
		this.showError("");
		this.$.signInButton.setDisabled(true);
		this.$.svc.call(args, { method: "setClient", onSuccess: "clientSaved", onFailure: "clientRefused" });
	},

	clientSaved: function (inSender, r) {
		if (this._consoleWindow) { try { this._consoleWindow.close(); } catch (e) {} this._consoleWindow = null; }
		this._client = r || this._client;
		this._setupMode = false;
		this.$.clientSetup.setShowing(false);
		this.$.clientSecret.setValue("");
		this.$.signInButton.setCaption("Sign In");
		this.showClientSummary();
		this.$.signInButton.setDisabled(false);
		this.performSignIn();
	},

	clientRefused: function (inSender, r) {
		var code = r && r.errorCode;
		this.$.signInButton.setDisabled(false);
		this.showError(code === "BAD_CLIENT_ID" ? "That is not a client ID. Copy the whole of it, ending in its domain." :
			code === "BAD_CLIENT_SECRET" ? "That is not the client's secret. Copy it from where the client was made." :
			"The client could not be kept: " + ((r && (r.errorText || r.errorCode)) || "no answer"));
	},

	// Google answers a bad client on its own page (invalid_client, redirect_uri_mismatch), and
	// the window is then closed by hand: say where to look.
	clientHint: function () {
		if (!this._client || !this._client.userClient) { return ""; }
		return " If the sign-in page showed an error, check the client ID and its type, or use a different client.";
	},

	showError: function (msg) {
		this.$.errorMessage.setContent(msg || "");
		this.$.errorBox.setShowing(!!msg);
	},

	trim: function (v) { return String(v === undefined || v === null ? "" : v).replace(/^\s+|\s+$/g, ""); },

	escape: function (v) {
		return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	},

	setStatus: function (t) { this.$.status.setContent(t); },

	// A redirect no WAM prefix watch takes (an app's own scheme with a single slash, as Google's
	// iOS clients' com.googleusercontent.apps.<id>:/oauthredirect) is watched as a pattern: the
	// prefix, its "." taken literally and anything else special escaped.
	redirectPatternFor: function (prefix) {
		if (!prefix || !window.OAuthWindow || window.OAuthWindow.watchable(prefix)) { return undefined; }
		var p = prefix.replace(/[.]/g, "[.]").replace(/[*+?^${}()|\\]/g, "\\$&");
		return window.OAuthWindow.patternFits(p) ? p : undefined;
	},

	// Step 1: get the authorize URL (+ PKCE verifier) from the (derived) service.
	performSignIn: function () {
		if (this.done) { return; }
		if (this._setupMode) { this.saveClient(); return; }
		this.showError("");
		if (!this.serviceUri) { this.finish({ returnValue: false, errorCode: "NO_SERVICE" }); return; }
		this.$.signInButton.setDisabled(true);
		this.setStatus("Opening sign-in…");
		this.$.svc.call({ state: "cloud" }, {
			method: "getAuthorizeUrl",
			onSuccess: "startEmbeddedAuth",
			onFailure: "svcFailure"
		});
	},

	// Step 2: navigate the inline Atlas WebView to the authorize URL (atlas-simple viewport).
	startEmbeddedAuth: function (inSender, inResponse) {
		// EXPERIMENTAL cookie sign-in (Google Drive COOKIE_SESSION): the service answers
		// getAuthorizeUrl with { cookieSignIn, url, successPrefix } instead of an OAuth authorize
		// URL. Open a plain Google login; reaching successPrefix (post-login redirect) means signed
		// in, and the session is confirmed server-side (confirmSession) - there is no ?code=.
		if (inResponse && inResponse.cookieSignIn) { this.startCookieAuth(inResponse); return; }
		// Device-code sign-in (Google Drive DEVICE_CODE): the service answers getAuthorizeUrl with
		// { deviceSignIn, userCode, verificationUrl, interval, expiresIn } instead of an authorize
		// URL. Google blocks its login in WAM's engine, so there is no sign-in window: show the code
		// and have the user approve it on another device, then poll the service (pollDeviceAuth).
		if (inResponse && inResponse.deviceSignIn) { this.startDeviceAuth(inResponse); return; }
		if (!inResponse || !inResponse.url) { this.svcFailure(inSender, inResponse); return; }
		this.oauthDone = false;
		this._oauthLoaded = false;
		this._authUrl = inResponse.url;
		// Hold the PKCE verifier across the whole web login: the service that made it gets
		// idle-killed during sign-in, so exchangeCode must be given it explicitly.
		this._codeVerifier = inResponse.codeVerifier;
		// The client the code is for (user clients): exchangeCode refuses it should that change.
		this._signInClientId = inResponse.clientId;
		// Redirect prefix to watch for = the redirect_uri embedded in the authorize URL (per-provider).
		var m = inResponse.url.match(/[?&]redirect_uri=([^&]+)/);
		this.redirectPrefix = inResponse.redirectUri || (m ? decodeURIComponent(m[1]) : "http://localhost/oauth2callback");
		this.log("cloud-auth: startEmbeddedAuth authUrl=" + (this._authUrl || "").substring(0, 100) +
			" | redirectPrefix=" + this.redirectPrefix);

		// Switch to the inline OAuth webview.
		this.$.entryView.hide();
		this.$.oauthBox.show();
		this.$.oauthStatus.setContent("Loading sign-in…");

		// No NPAPI plugin (LuneOS): host the sign-in page in its own WAM window. Cloud
		// redirect_uris are ordinary http/https URLs, so OAuthWindow captures the result by
		// reading the popup's location once it reaches redirectPrefix — the same match
		// checkOAuthRedirect() makes for the embedded WebView's navigation events.
		if (window.OAuthWindow && !window.OAuthWindow.hasPluginWebView()) {
			this.$.oauthStatus.setContent("Sign in in the window that just opened. " +
				"You'll be returned here automatically.");
			var lune = this;
			this._oauthWindow = window.OAuthWindow.open({
				url: this._authUrl,
				name: "cloudSignIn",
				redirectPrefix: this.redirectPrefix,
				redirectPattern: this.redirectPatternFor(this.redirectPrefix),
				timeoutMs: 240000,
				onRedirect: function (url) { lune.checkOAuthRedirect(url); },
				onError: function (msg) { lune.abortOAuth(msg); }
			});
			return;
		}

		if (!this.$.oauthWeb) {
			this.$.oauthBox.createComponent({
				name: "oauthWeb", kind: "WebView", width: "100%", height: "600px",
				// atlas-simple (MODE-2) viewport: a screen-sized render buffer -> correct tap coordinates,
				// legible layout, AND fast load (no 1024x3072 tall-buffer full readback, which made MODE-1
				// take ~30s vs <10s). Requires the BrowserServer-atlas fix that makes setWindowSize's
				// width-change path respect m_simpleMode (else the buffer desyncs -> onFrame drops -> white).
				// Seed the URL with the marker so the FIRST ensureWebView builds the mult=1 viewport.
				url: "atlas-simple:about:blank",
				onConnected: "oauthConnected", onError: "oauthWebError",
				// Cloud redirect_uris are http/https/custom (not msauth), so capture in JS from these
				// navigation events (URL starts with redirectPrefix) rather than the engine msauth hook.
				onUrlRedirected: "oauthRedirectedNav", onPageTitleChanged: "oauthTitleNav",
				// Page-load progress bar feedback (each of the 3 auth pages fires start/progress/complete).
				onLoadStarted: "oauthLoadStarted", onLoadProgress: "oauthLoadProgress",
				onLoadComplete: "oauthLoadDone", onLoadStopped: "oauthLoadDone"
			}, { owner: this });
			this.$.oauthBox.render();
		} else {
			this.oauthConnected();
		}
		// Fallback if onConnected doesn't fire (enyo 0.10 has no startJob/stopJob -> window timers).
		this.clearOAuthLoadTimer();
		var self = this;
		this._oauthLoadTimer = window.setTimeout(function () { self.oauthConnected(); }, 3000);
		if (this._oauthDeadline) { window.clearTimeout(this._oauthDeadline); }
		this._oauthDeadline = window.setTimeout(function () { self.oauthTimeout(); }, 240000);
	},

	// EXPERIMENTAL cookie sign-in: open a plain Google login in a WAM window and watch for the
	// post-login redirect to successPrefix (e.g. https://drive.google.com/). The session cookies
	// are set in the WAM store during login; the service reads them (confirmSession). No ?code=.
	startCookieAuth: function (r) {
		this.oauthDone = false;
		this._cookieMode = true;
		this._authUrl = r.url;
		this.redirectPrefix = r.successPrefix || "https://drive.google.com/";
		this.log("cloud-auth: cookie sign-in, successPrefix=" + this.redirectPrefix);
		this.$.entryView.hide();
		this.$.oauthBox.show();
		this.$.oauthStatus.setContent("Sign in to Google in the window that just opened. " +
			"You'll be returned here automatically.");
		if (window.OAuthWindow && !window.OAuthWindow.hasPluginWebView()) {
			var self = this;
			this._oauthWindow = window.OAuthWindow.open({
				url: this._authUrl,
				name: "cloudSignIn",
				redirectPrefix: this.redirectPrefix,
				redirectPattern: this.redirectPatternFor(this.redirectPrefix),
				timeoutMs: 300000,
				onRedirect: function (url) { self.checkOAuthRedirect(url); },
				onError: function (msg) { self.abortOAuth(msg); }
			});
			return;
		}
		// Cookie sign-in needs the LuneOS window engine (no inline plugin webview path for it).
		this.abortOAuth("Cookie sign-in needs the LuneOS window engine.");
	},

	// Step 3b (cookie mode): the login window reached successPrefix -> ask the service to read the
	// WAM cookie jar and confirm the Drive session, then return its credentials to Accounts.
	confirmCookieSession: function () {
		this.$.oauthBox.hide();
		this.$.entryView.show();
		this.setStatus("Checking your Google Drive…");
		this.$.svc.call({}, { method: "confirmSession", onSuccess: "exchangeSuccess", onFailure: "exchangeFailure" });
	},

	// Device-code sign-in: Google blocks its login in WAM's engine, so instead of a sign-in window
	// show the user a short code to enter on another device (a browser Google trusts), and poll the
	// service until they approve. Stays on the entry view — no webview, no OAuthWindow.
	startDeviceAuth: function (r) {
		this.oauthDone = false;
		this._deviceMode = true;
		this._devicePollMs = Math.max(2, (r.interval || 5)) * 1000;
		var url = r.verificationUrl || "https://www.google.com/device";
		var shown = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
		this.setStatus(
			"On your phone or computer, open <b>" + this.escape(shown) + "</b><br>and enter this code:" +
			"<br><br><span style=\"font-size:1.7em; letter-spacing:2px; font-weight:bold;\">" +
			this.escape(r.userCode || "") + "</span>" +
			"<br><br>Waiting for you to approve the sign-in…");
		this.log("cloud-auth: device sign-in userCode=" + (r.userCode || "") + " url=" + url +
			" interval=" + (r.interval || 5) + " expiresIn=" + (r.expiresIn || 0));
		var self = this;
		var secs = (r.expiresIn && r.expiresIn > 0 ? r.expiresIn : 1800) * 1000;
		this._deviceDeadline = window.setTimeout(function () { self.deviceTimeout(); }, secs);
		this.scheduleDevicePoll();
	},

	scheduleDevicePoll: function () {
		if (this.done || this.oauthDone) { return; }
		var self = this;
		this._devicePollTimer = window.setTimeout(function () { self.pollDeviceOnce(); }, this._devicePollMs);
	},

	pollDeviceOnce: function () {
		if (this.done || this.oauthDone) { return; }
		this.$.svc.call({}, { method: "pollDeviceAuth", onSuccess: "onDevicePoll", onFailure: "onDevicePollFail" });
	},

	// pollDeviceAuth -> { status: pending|slow_down|ok|denied|expired|error, ... }. On ok the reply
	// also carries { username, alias, credentials } — the same shape exchangeCode returns.
	onDevicePoll: function (inSender, inResponse) {
		if (this.done || this.oauthDone) { return; }
		var st = inResponse && inResponse.status;
		if (st === "ok") {
			this.oauthDone = true;
			this.clearDeviceTimers();
			this.exchangeSuccess(inSender, inResponse);
			return;
		}
		if (st === "slow_down") { this._devicePollMs += 5000; }
		if (st === "pending" || st === "slow_down") { this.scheduleDevicePoll(); return; }
		this.clearDeviceTimers();
		var reason = (st === "denied") ? "The sign-in was declined on the other device." :
			(st === "expired") ? "The code expired before it was entered. Please try again." :
			("Sign-in failed (" + ((inResponse && inResponse.error) || "unknown") + ").");
		this.deviceFail(reason);
	},

	// A transient bus/service hiccup while polling: keep trying until the deadline.
	onDevicePollFail: function () {
		if (this.done || this.oauthDone) { return; }
		this.scheduleDevicePoll();
	},

	deviceTimeout: function () {
		if (this.done || this.oauthDone) { return; }
		this.deviceFail("Sign-in timed out — please try again.");
	},

	deviceFail: function (msg) {
		this.oauthDone = true;
		this._deviceMode = false;
		this.clearDeviceTimers();
		this.$.signInButton.setDisabled(false);
		this.setStatus(this.escape(msg) + this.clientHint());
	},

	clearDeviceTimers: function () {
		if (this._devicePollTimer) { window.clearTimeout(this._devicePollTimer); this._devicePollTimer = null; }
		if (this._deviceDeadline) { window.clearTimeout(this._deviceDeadline); this._deviceDeadline = null; }
	},

	clearOAuthLoadTimer: function () {
		if (this._oauthLoadTimer) { window.clearTimeout(this._oauthLoadTimer); this._oauthLoadTimer = null; }
	},

	clearOAuthTimers: function () {
		this.clearOAuthLoadTimer();
		if (this._oauthDeadline) { window.clearTimeout(this._oauthDeadline); this._oauthDeadline = null; }
		this.clearDeviceTimers();
	},

	// Adapter connected -> enter atlas-simple viewport then navigate to the authorize URL.
	oauthConnected: function () {
		if (this._oauthLoaded || !this._authUrl || !this.$.oauthWeb) { return; }
		this._oauthLoaded = true;
		this.clearOAuthLoadTimer();
		this.log("cloud-auth: oauthConnected -> openURL atlas-simple:" + (this._authUrl || "").substring(0, 60));
		try {
			this.$.oauthWeb.callBrowserAdapter("openURL", ["atlas-simple:" + this._authUrl]);
		} catch (e) {
			this.log("cloud-auth: openURL failed: " + e);
			this._oauthLoaded = false;
			this.oauthWebError();
		}
	},

	// ---- page-load progress bar --------------------------------------------
	setProgress: function (pct) {
		if (this.$.oauthProgress) { this.$.oauthProgress.applyStyle("width", pct + "%"); }
	},
	oauthLoadStarted: function () {
		if (this.oauthDone) { return; }
		this.setProgress(8);
		if (this.$.oauthStatus) { this.$.oauthStatus.setContent(""); }
	},
	oauthLoadProgress: function (inSender, inProgress) {
		if (this.oauthDone) { return; }
		var p = (inProgress <= 1) ? inProgress * 100 : inProgress;   // normalize 0-1 or 0-100
		if (p < 8) { p = 8; } if (p > 100) { p = 100; }
		this.setProgress(p);
	},
	oauthLoadDone: function () {
		this.setProgress(100);
		var self = this;
		window.setTimeout(function () { self.setProgress(0); }, 350);
	},

	// Navigation-event capture (the primary path for cloud http/https redirect_uris).
	oauthRedirectedNav: function (inSender, inUrl) { this.checkOAuthRedirect(inUrl); },
	oauthTitleNav: function (inSender, inTitle, inUrl) { this.checkOAuthRedirect(inUrl); },
	// actionData("oauthRedirect") capture (native-scheme path, for any custom-scheme provider).
	engineOAuthRedirect: function (url) { this.checkOAuthRedirect(url); },

	// Every navigation is checked against the redirect_uri prefix (mirrors the old Atlas card's
	// BrowserApp.checkOAuthRedirect). On a match carrying ?code=..., stop and exchange.
	checkOAuthRedirect: function (url) {
		if (this.oauthDone || this.done || !url) { return; }
		if (url.indexOf(this.redirectPrefix) !== 0) { return; }   // not the redirect target
		// Cookie mode: reaching the prefix (the post-login page) IS success - there is no code to
		// exchange; the session lives in the WAM cookie store, which the service reads.
		if (this._cookieMode) {
			this.oauthDone = true;
			this.clearOAuthTimers();
			var lune = this;
			window.setTimeout(function () { lune.destroyOAuthWeb(); lune.confirmCookieSession(); }, 0);
			return;
		}
		var err = this.queryParam(url, "error");
		var code = this.queryParam(url, "code");
		if (!err && !code) { return; }   // redirect target but no result yet
		this.oauthDone = true;           // guard immediately (this fires from a WebView nav event)
		this.clearOAuthTimers();
		// Region-sharded providers (pCloud) put extra params on the redirect that their exchangeCode
		// needs (hostname / locationid = which data region the account lives in). Capture verbatim;
		// harmless for every other provider - the generic exchangeCode ignores unknown args.
		this.capturedHostname   = this.queryParam(url, "hostname");
		this.capturedLocationId = this.queryParam(url, "locationid");
		// DEFER teardown+exchange OUT of the WebView's own navigation-event callback. Destroying the
		// plugin synchronously from inside its event dispatch re-enters the dying webview and crashes
		// the host (LunaSysMgr restart). setTimeout(0) runs it on a fresh stack after the event unwinds.
		var self = this;
		window.setTimeout(function () {
			self.destroyOAuthWeb();
			if (err) { self.finish({ returnValue: false, errorCode: "OAUTH_DENIED", detail: err }); return; }
			self.exchange(code);
		}, 0);
	},

	oauthWebError: function () {
		if (this.oauthDone || this.done) { return; }
		this.log("cloud-auth: oauth webview error");
		this.abortOAuth("Could not open the sign-in page. Please try again.");
	},

	oauthTimeout: function () {
		if (this.oauthDone || this.done) { return; }
		this.abortOAuth("Sign-in timed out — please try again.");
	},

	// Return to the entry view (on error/timeout) and release the webview.
	abortOAuth: function (msg) {
		this.clearOAuthTimers();
		this.destroyOAuthWeb();
		this.$.oauthBox.hide();
		this.$.entryView.show();
		this.$.signInButton.setDisabled(false);
		this.setStatus(this.escape((msg || "") + (msg ? this.clientHint() : "")));
	},

	destroyOAuthWeb: function () {
		this.clearOAuthLoadTimer();
		this._oauthLoaded = false;
		// LuneOS path: drop the sign-in window and its listeners/timers. Safe to call twice —
		// OAuthWindow already tore itself down if it was the one that captured the redirect.
		if (this._oauthWindow) {
			try { this._oauthWindow.close(); } catch (e0) {}
			this._oauthWindow = null;
		}
		if (this.$.oauthWeb) {
			try { this.$.oauthWeb.callBrowserAdapter("disconnectBrowserServer", []); } catch (e) {}
			try { this.$.oauthWeb.destroy(); } catch (e2) {}
			this.$.oauthWeb = null;
		}
	},

	// Step 3: code -> tokens via the (derived) service (which uses the modern curl).
	exchange: function (code) {
		if (!code) { this.finish({ returnValue: false, errorCode: "NO_CODE" }); return; }
		this.$.oauthBox.hide();
		this.$.entryView.show();
		this.setStatus("Signing in…");
		var payload = { code: code, codeVerifier: this._codeVerifier };
		if (this._signInClientId) { payload.clientId = this._signInClientId; }
		// Forward the region hints only when the redirect carried them (pCloud); other providers
		// never set these, so their exchangeCode call is unchanged.
		if (this.capturedHostname)   { payload.hostname   = this.capturedHostname; }
		if (this.capturedLocationId) { payload.locationid = this.capturedLocationId; }
		this.$.svc.call(payload, {
			method: "exchangeCode",
			onSuccess: "exchangeSuccess",
			onFailure: "exchangeFailure"
		});
	},

	// Step 4: return credentials to Accounts (tag with template on create).
	exchangeSuccess: function (inSender, inResponse) {
		if (this.params && this.params.template) {
			inResponse.templateId = this.params.template.templateId;
			inResponse.template   = this.params.template;
		}
		this.finish(inResponse);
	},

	exchangeFailure: function (inSender, inResponse) {
		// The user's own client: a wrong secret or a client Google will not take is theirs to
		// fix here, so the card stays, with the reason, rather than ending the sign-in.
		if (this._client && this._client.userClient && !this.done) {
			this.$.signInButton.setDisabled(false);
			this.setStatus("");
			this.showError("Google did not take the sign-in (" + ((inResponse && (inResponse.errorText || inResponse.errorCode)) ||
				"no answer") + "). Check the client's secret and type, or use a different client.");
			this.showClientSummary();
			return;
		}
		this.finish({ returnValue: false, errorCode: "EXCHANGE_FAILED", detail: inResponse });
	},

	svcFailure: function (inSender, inResponse) {
		if (this.done) { return; }
		this.finish({ returnValue: false, errorCode: "SERVICE_UNAVAILABLE", detail: inResponse });
	},

	cancel: function () {
		if (this.done) { return; }
		this.clearOAuthTimers();
		this.destroyOAuthWeb();
		if (this._consoleWindow) { try { this._consoleWindow.close(); } catch (e) {} this._consoleWindow = null; }
		this.finish({});   // empty result => cancelled
	},

	finish: function (result) {
		this.done = true;
		this.clearOAuthTimers();
		// The result holds the credentials: log only how it ended.
		this.log("cloud-auth: sending result returnValue=" + (result && result.returnValue) +
			(result && result.errorCode ? " errorCode=" + result.errorCode : ""));
		this.$.xresult.sendResult(result);
	},

	queryParam: function (url, key) {
		var m = url.match(new RegExp("[?&]" + key + "=([^&#]*)"));
		return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : null;
	}
});
