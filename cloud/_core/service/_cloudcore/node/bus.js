/* bus.js - the connector on the luna bus, through palmbus directly.
 *
 * As Documents' own service does (org.webosports.app.documents.service), and not through
 * webos-service: that one creates an activity for every call, and a call waits forever when the
 * activity manager refuses it. The service exits after an idle time; the bus starts it again on
 * the next call.
 *
 *   const bus = createBus({ palmbus, name });
 *   bus.serve({ listFolder: { allow: ["org.webosports.app.documents"], timeoutMs: 60000,
 *                             handler: async (params, ctx) => ({ entries }) } });
 *   await bus.call("luna://com.palm.service.accounts/readCredentials", { accountId });
 *
 * Every request gets exactly one reply, whatever the handler does: its return value with
 * returnValue:true, or what it threw (errors.toReply), or TIMEOUT when it has not settled by
 * the method's deadline. The payload must be a JSON object. A method's `allow` is a list of
 * caller globs (* ? as in the account templates, as acl.js matched them); none means open.
 * `quit` and `info` are there for the installer, which asks a service to quit before an update.
 * A method with `job: true` runs as a job (jobs.js): a caller that says continuable gets
 * pending and a jobId while it is still working, and comes back for it; a running job keeps the
 * service from leaving as a request in flight does.
 */
"use strict";

const { CloudError, toReply, isUnexpected } = require("./errors.js");
const { createJobs } = require("./jobs.js");

const IDLE_MS = 30000;
const CALL_TIMEOUT_MS = 30000;
const METHOD_TIMEOUT_MS = 60000;

// The caller of an incoming message, as com.palm.service.accounts and acl.js take it: the app id
// (a WAM app's comes as "<appid> <pid>"), or else the calling service's name; "" for neither
// (a raw luna-send from a shell).
function callerId(msg) {
	let id = "";
	try { id = msg.applicationID() || msg.senderServiceName() || ""; }
	catch (e) { id = ""; }
	return String(id).split(" ")[0];
}

// Template glob: * any run, ? one character, everything else literal.
function globMatch(glob, id) {
	const re = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp("^" + re + "$").test(id);
}

function permitted(allow, caller) {
	if (!allow || !allow.length) { return true; }
	return allow.some((g) => globMatch(g, caller));
}

function decodePayload(text) {
	let p;
	try { p = JSON.parse(text || "{}"); }
	catch (e) { throw new CloudError("BAD_ARGS", "the payload is not JSON"); }
	if (!p || typeof p !== "object" || Array.isArray(p)) {
		throw new CloudError("BAD_ARGS", "the payload must be a JSON object");
	}
	return p;
}

function createBus({ palmbus, name, idleMs = IDLE_MS, callTimeoutMs = CALL_TIMEOUT_MS,
	exit = (code) => process.exit(code), log = console, jobOptions = {} } = {}) {
	const handle = new palmbus.Handle(name);
	let methods = {};
	let inflight = 0;
	let idle = null;
	let stopped = false;
	// A method with `subscribable: true`, called with "subscribe": true, keeps the call open after
	// its first reply (ctx.subscription.push(obj) sends the later ones). The open ones, by the
	// call's uniqueToken, so the hub's "cancel" event can end them.
	const subscriptions = new Map();
	const jobs = createJobs(Object.assign({ log,
		hold: () => { inflight++; touch(); },
		release: () => { inflight--; touch(); } }, jobOptions));

	// The idle clock runs only while no request is being worked on: an upload can take minutes.
	// Leaving must not drop a request the hub is already sending us, or its caller gets "Message
	// status unknown". palmbus hands bus messages over from a libuv check handle (after the poll),
	// so the exit is decided in the next turn's timers, after any message read in this one was
	// dispatched, and called off if one came in. Then the name is given back to the hub at once
	// (unregister), so it starts a new instance for the next request instead of routing it to a
	// process that is still tearing down; the process exits after that.
	let generation = 0;
	function leave(code, why) {
		log.log(name + ": " + why + ", exiting");
		try { if (typeof handle.unregister === "function") { handle.unregister(); } }
		catch (e) { log.error(name + ": unregister failed: " + ((e && e.message) || e)); }
		exit(code);
	}
	function touch() {
		generation++;
		if (idle) { clearTimeout(idle); idle = null; }
		if (stopped || inflight > 0 || !idleMs) { return; }
		const mine = generation;
		idle = setTimeout(() => {
			idle = setTimeout(() => {
				idle = null;
				if (mine !== generation || stopped || inflight > 0) { return; }
				leave(0, "idle");
			}, 0);
		}, idleMs);
	}

	function builtin(method) {
		if (method === "info") {
			return { handler: () => ({ id: name, methods: Object.keys(methods).concat(["quit", "info"]) }) };
		}
		if (method === "quit") {
			return { handler: () => { setTimeout(() => leave(0, "asked to quit"), 200); return { status: "quitting" }; } };
		}
		return null;
	}

	async function dispatch(msg) {
		inflight++;
		touch();
		let done = false, deadline = null;
		const respond = (obj) => {
			let text;
			try { text = JSON.stringify(obj); }
			catch (e) { text = JSON.stringify(toReply(e)); }
			try { msg.respond(text); }
			catch (e) { log.error(name + ": respond failed: " + ((e && e.message) || e)); }
		};
		// The subscription a subscribable method's call opens, set below once the payload is read.
		let sub = null;
		const send = (obj) => {
			if (done) { return; }
			done = true;
			if (deadline) { clearTimeout(deadline); }
			// Cancelled before its first reply: send nothing.
			if (!(sub && sub.cancelled)) { respond(obj); }
			// A subscription stays in flight (no idle exit) until it is cancelled; one whose first
			// reply is an error ends with it, the request over.
			if (sub && !sub.cancelled && obj && obj.returnValue !== false) {
				sub.open = true;
				return;
			}
			if (sub) { sub.close(); }
			inflight--;
			touch();
		};
		let method = "?";
		try {
			method = String(msg.method());
			const spec = (Object.prototype.hasOwnProperty.call(methods, method) && methods[method]) || builtin(method);
			if (!spec) { throw new CloudError("NOT_SUPPORTED", "unknown method " + method); }
			const caller = callerId(msg);
			if (!permitted(spec.allow, caller)) {
				log.log(name + ": " + method + " denied caller '" + caller + "'; allows " + spec.allow.join(","));
				throw new CloudError("PERMISSION_DENIED", "caller '" + caller + "' is not permitted to call this method");
			}
			const params = decodePayload(msg.payload());
			// Subscribed when the method takes subscriptions and the call asks for one (from the
			// payload's "subscribe", as the hub does not tell a method how it was called).
			if (spec.subscribable && params.subscribe) {
				sub = openSubscription(msg, respond, () => { inflight--; touch(); });
			}
			const ms = spec.timeoutMs || METHOD_TIMEOUT_MS;
			deadline = setTimeout(() => {
				log.error(name + ": " + method + " did not finish in " + ms + " ms");
				send({ returnValue: false, errorCode: "TIMEOUT", errorText: method + " timed out after " + Math.round(ms / 1000) + " s" });
			}, ms);
			const ctx = { caller, method, call: bus.call, subscription: sub };
			const out = spec.job ? await jobs.run(spec, params, ctx) : await spec.handler(params, ctx);
			const reply = Object.assign({ returnValue: true }, (out && typeof out === "object") ? out : {});
			reply.returnValue = true;
			send(reply);
		} catch (e) {
			const reply = toReply(e);
			if (isUnexpected(e)) { log.error(name + ": " + method + " threw: " + ((e && e.stack) || e)); }
			else { log.log(name + ": " + method + " failed: " + reply.errorCode + ": " + reply.errorText); }
			send(reply);
		}
	}

	/* A subscription: push(obj) sends a later reply while it is open; onCancel(fn) is called when
	 * the caller cancels it (at once, if it already has). The hub tells of a cancel through the
	 * handle's "cancel" event, for a call registered with subscriptionAdd. */
	function openSubscription(msg, respond, release) {
		let token = null;
		try { token = String(msg.uniqueToken()); } catch (e) { token = null; }
		const cancels = [];
		const sub = {
			open: false,
			cancelled: false,
			push(obj) {
				if (sub.open && !sub.cancelled) { respond(obj); }
			},
			onCancel(fn) {
				if (sub.cancelled) { fn(); } else { cancels.push(fn); }
			},
			cancel() {
				if (sub.cancelled) { return; }
				sub.cancelled = true;
				sub.close();
				for (const fn of cancels.splice(0)) {
					try { fn(); } catch (e) { log.error(name + ": cancel failed: " + ((e && e.stack) || e)); }
				}
				if (sub.open) { sub.open = false; release(); }
			},
			close() {
				if (token !== null && subscriptions.get(token) === sub) { subscriptions.delete(token); }
			},
		};
		if (token !== null) {
			subscriptions.set(token, sub);
			try { handle.subscriptionAdd(token, msg); }
			catch (e) { log.error(name + ": subscriptionAdd failed: " + ((e && e.message) || e)); }
		}
		return sub;
	}

	const bus = {
		handle,

		// Register `methods` ({ name: { handler, allow?, timeoutMs? } }) and start answering.
		serve(table) {
			methods = Object.assign({}, table);
			for (const m of Object.keys(methods).concat(["quit", "info"])) { handle.registerMethod("/", m); }
			handle.addListener("request", (msg) => { dispatch(msg); });
			// A subscriber went away, or cancelled its call.
			handle.addListener("cancel", (msg) => {
				let token = null;
				try { token = String(msg.uniqueToken()); } catch (e) { token = null; }
				const sub = token !== null && subscriptions.get(token);
				if (sub) { sub.cancel(); }
			});
			touch();
			return bus;
		},

		// One call to another service: the parsed reply, or a CloudError carrying the reply's
		// errorCode when it says returnValue:false. No reply within timeoutMs is BUS_TIMEOUT.
		call(uri, args, { timeoutMs = callTimeoutMs } = {}) {
			return new Promise((resolve, reject) => {
				let req = null, settled = false;
				const finish = (fn, v) => { if (settled) { return; } settled = true; clearTimeout(timer); fn(v); };
				const timer = setTimeout(() => {
					finish(reject, new CloudError("BUS_TIMEOUT", uri + ": no reply in " + timeoutMs + " ms"));
					try { if (req && typeof req.cancel === "function") { req.cancel(); } } catch (e) { /* gone already */ }
				}, timeoutMs);
				try {
					req = handle.call(uri, JSON.stringify(args || {}));
					req.addListener("response", (m) => {
						let r;
						try { r = JSON.parse(m.payload()); }
						catch (e) { finish(reject, new CloudError("BUS_BAD_REPLY", uri + ": reply is not JSON")); return; }
						if (!r || typeof r !== "object" || r.returnValue === false) {
							const code = (r && r.errorCode !== undefined && r.errorCode !== null) ? r.errorCode : "BUS_ERROR";
							finish(reject, new CloudError(code, (r && r.errorText) || (uri + " failed")));
							return;
						}
						finish(resolve, r);
					});
				} catch (e) {
					finish(reject, new CloudError("BUS_ERROR", uri + ": " + ((e && e.message) || e)));
				}
			});
		},

		// Tests: stop the idle clock, give up every job.
		stop() { stopped = true; if (idle) { clearTimeout(idle); idle = null; } jobs.stop(); },

		jobs,

		get inflight() { return inflight; },

		// Tests: how many subscriptions are open.
		get subscriptions() { return subscriptions.size; },
	};
	return bus;
}

module.exports = { createBus, callerId, globMatch, permitted, decodePayload, IDLE_MS };
