// customUI validator for the com.palm.eas.bridge account type ("Exchange (Intune)").
//
// The account is an ordinary mojomail-eas (com.palm.eas) Exchange account, but its
// OAuth2 access token is minted from the refresh token held by the Waydroid-managed
// Microsoft Auth Broker (Company Portal) rather than from a password. This UI stores
// no secret: on Connect it asks the local eas-token-bridge daemon for a fresh token
// (XHR to 127.0.0.1), then returns it to the accounts framework as
// credentials.common.accessToken. The framework creates the account and fires
// com.palm.eas/accountCreated, which seeds the first sync; the daemon thereafter
// re-mints the token before each ~1 h expiry. Remove uses the standard flow, so the
// account can be deleted and re-added at will.
//
// Mirrors org.webosports.app.musicauth: same accounts lib, CrossAppResult, XHR.
var BRIDGE = "http://127.0.0.1:8731";

enyo.kind({
	name: "EasBridgeAuth",
	kind: enyo.VFlexBox,
	className: "enyo-bg",
	components: [
		{ kind: "Toolbar", className: "enyo-toolbar-light accounts-header", pack: "center", components: [
			{ name: "headerIcon", kind: "Image", src: "icon.png",
			  style: "width:32px; height:32px; vertical-align:middle; margin-right:6px;" },
			{ kind: "Control", name: "title", content: "Exchange (Intune)" }
		]},
		{ className: "accounts-header-shadow" },
		{ kind: "Scroller", flex: 1, components: [
			{ className: "box-center", components: [
				{ name: "info", className: "accounts-body-text", allowHtml: true,
				  style: "padding:14px 16px; line-height:1.45;", content:
					"This adds your work Exchange mail using the sign-in from the managed " +
					"<b>Company Portal</b> app. No password is stored on the device.<br/><br/>" +
					"Make sure you are signed in to Company Portal first, then tap Connect." },
				{ name: "status", className: "accounts-body-text", showing: false,
				  style: "padding:0 16px 8px; opacity:0.85;" },
				{ name: "connectButton", kind: "Button", caption: "Connect", className: "accounts-btn",
				  onclick: "doConnect" },
				{ name: "removeAccountButton", kind: "Accounts.RemoveAccount", className: "accounts-btn",
				  showing: false, style: "padding-top:6px;", onAccountsRemove_Done: "removeDone" }
			]}
		]},
		{ kind: "CrossAppResult" }
	],

	create: function () {
		this.inherited(arguments);
		this.done = false;
		this.handleLaunch(enyo.windowParams || {});
	},

	handleLaunch: function (p) {
		p = p || {};
		this.templateObj = p.template || null;
		this.templateId = (this.templateObj && this.templateObj.templateId) || p.templateId || "com.palm.eas.bridge";
		this.accountId = (p.account && (p.account._id || p.account.id)) || p.accountId || null;
		if (this.accountId && p.account) {
			// Editing an existing account -> offer the standard Remove Account button.
			this.$.info.setContent("This work Exchange account signs in through the managed " +
				"Company Portal app. Tap Connect to refresh its sign-in, or remove it below.");
			try { this.$.removeAccountButton.init(p.account); this.$.removeAccountButton.show(); } catch (e) {}
		}
	},

	setStatus: function (msg) {
		this.$.status.setContent(msg || "");
		this.$.status.setShowing(!!msg);
	},

	doConnect: function () {
		this.$.connectButton.setDisabled(true);
		this.setStatus("Connecting to the Company Portal sign-in\u2026");
		this.get(BRIDGE + "/mint", enyo.bind(this, function (ok, j) {
			if (!(ok && j && j.returnValue && j.accessToken)) {
				this.$.connectButton.setDisabled(false);
				var err = (j && j.error) ? (": " + j.error) : "";
				this.setStatus("Couldn't get a sign-in from Company Portal" + err +
					". Open Company Portal, sign in, then tap Connect again.");
				return;
			}
			this.finish({
				returnValue: true, templateId: this.templateId, template: this.templateObj,
				username: j.username, alias: j.username,
				config: j.server ? { server: j.server } : {},
				credentials: { common: { accessToken: j.accessToken, expiry: j.expiry } }
			});
		}));
	},

	finish: function (result) {
		if (this.done) { return; }
		this.done = true;
		try { this.$.crossAppResult.sendResult(result); } catch (e) {}
	},
	removeDone: function () { this.$.crossAppResult.sendResult({ returnValue: false }); },
	cancel: function () { this.finish({ returnValue: false }); },

	// --- xhr ---
	get: function (url, cb) {
		try {
			var x = new XMLHttpRequest();
			x.open("GET", url, true);
			x.onreadystatechange = function () {
				if (x.readyState !== 4) { return; }
				var j = null; try { j = JSON.parse(x.responseText); } catch (e) {}
				cb(x.status >= 200 && x.status < 300, j);
			};
			x.onerror = function () { cb(false, null); };
			x.send();
		} catch (e) { cb(false, null); }
	}
});
