// node --test tests/unit
// Enyo 0.10 finds a component's kind by its exact name, so "control" is no kind at all
// ("Failed to find a constructor for kind [control]") and the whole page stays white, as the
// S3 sign-in did. Every kind is capitalised, or a dotted enyo.* name.
//
// Enyo 0.10's enyo.Input takes its HTML input type from the published property inputType
// (inputTypeChanged sets the inner element's type). A "type" property on it is ignored, which left
// MEGA's password field showing the password in clear text. Passwords use kind "PasswordInput".
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");

function sources(dir, out = []) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory() && !["node_modules", ".git", "tests"].includes(e.name)) sources(p, out);
		else if (e.isFile() && e.name.endsWith(".js") && p.includes(`${path.sep}apps${path.sep}`)) out.push(p);
	}
	return out;
}

// The component literal that opens with kind: "Input", up to its first closing brace.
const INPUT_WITH_TYPE = /kind:\s*"Input"[^{}]*?\btype\s*:/g;

test("no Enyo Input in the apps sets type (ignored; use inputType or PasswordInput)", () => {
	const bad = [];
	for (const file of sources(ROOT)) {
		const src = fs.readFileSync(file, "utf8");
		for (const m of src.matchAll(INPUT_WITH_TYPE)) {
			bad.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split("\n").length}`);
		}
	}
	assert.deepStrictEqual(bad, []);
});

test("every Enyo kind in the apps is a name Enyo can find", () => {
	const bad = [];
	for (const file of sources(ROOT)) {
		const src = fs.readFileSync(file, "utf8");
		for (const m of src.matchAll(/\bkind:\s*"([^"]*)"/g)) {
			if (!/^([A-Z]|enyo\.[A-Z])/.test(m[1])) {
				bad.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split("\n").length} ${m[1]}`);
			}
		}
	}
	assert.deepStrictEqual(bad, []);
});

// A server's address is typed into a URL field. As plain text the keyboard takes it for prose
// and puts a space after each period, so "irc.libera.chat" came out as "irc. libera. chat".
// An Input named for a server or a URL says inputType: "url", which the keyboard leaves alone.
const ADDRESS_INPUT = /kind:\s*"Input"[^{}]*?\bname:\s*"(server|serverField|url)"[^{}]*\}/g;

test("every Enyo Input for a server or URL in the apps is inputType url", () => {
	const bad = [];
	let found = 0;
	for (const file of sources(ROOT)) {
		const src = fs.readFileSync(file, "utf8");
		for (const m of src.matchAll(ADDRESS_INPUT)) {
			found++;
			if (!/\binputType:\s*"url"/.test(m[0])) {
				bad.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split("\n").length} ${m[1]}`);
			}
		}
	}
	assert.ok(found > 0, "no server or URL Input found: the pattern no longer matches the apps");
	assert.deepStrictEqual(bad, []);
});
