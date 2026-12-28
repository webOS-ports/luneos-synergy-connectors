// node --test tests/unit
// _cloudcore/node/photocopies.js: photos fetched to local files for the Photos service, one after
// the other or a few at a time; what failed, what was out of time, and what is swept away.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { photoCopies } = require(path.join(__dirname, "../../cloud/_core/service/_cloudcore/node/photocopies.js"));
const core = require(path.join(__dirname, "../../cloud/_core/service/_cloudcore/node"));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "photocopies-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {} };
let n = 0;
const copies = (opts) => photoCopies(Object.assign({ dir: path.join(TMP, "c" + (++n)), log: quiet }, opts));
const items = (count) => Array.from({ length: count }, (_, i) => ({ key: "k" + i, name: "p" + i + ".jpg" }));

// fetchOne that writes the item's key, takes ms(item) and counts how many run at once
function gauge(ms = () => 5) {
	const g = { open: 0, max: 0, started: [] };
	g.fn = async (item, dest) => {
		g.started.push(item.key);
		g.open++;
		g.max = Math.max(g.max, g.open);
		await sleep(ms(item));
		g.open--;
		fs.writeFileSync(dest, item.key);
	};
	return g;
}

test("fetch: one after the other, each to its file under the album's folder, the links by key", async () => {
	const c = copies();
	const g = gauge();
	const list = items(5);
	const { links, late, failed } = await c.fetch("album", list, g.fn);
	assert.strictEqual(g.max, 1);
	assert.deepStrictEqual(g.started, list.map((it) => it.key));
	assert.deepStrictEqual([late.size, failed.size], [0, 0]);
	for (const it of list) {
		const file = c.file("album", it.key, it.name);
		assert.strictEqual(links.get(it.key), "file://" + file);
		assert.strictEqual(path.dirname(file), c.albumDir("album"));
		assert.strictEqual(fs.readFileSync(file, "utf8"), it.key);
	}
	assert.strictEqual(core.photoCopies, photoCopies, "in the core's exports");
});

test("fetch: with a limit, that many at once and no more; every link is there", async () => {
	const c = copies();
	const g = gauge((it) => 30 - 2 * Number(it.key.slice(1)));      // later items come down first
	const list = items(12);
	const done = [];
	const { links } = await c.fetch("album", list, g.fn, { limit: 3, progress: (d) => done.push(d) });
	assert.strictEqual(g.max, 3);
	assert.deepStrictEqual([...links.keys()].sort(), list.map((it) => it.key).sort());
	assert.deepStrictEqual(done, list.map((_, i) => i + 1));
});

test("fetch: one that fails is in failed and has no link, the rest go on; out of time is late and not begun", async () => {
	let c = copies();
	const list = items(4);
	let r = await c.fetch("album", list, async (it, dest) => {
		if (it.key === "k1") { throw Object.assign(new Error("no"), { status: 500 }); }
		fs.writeFileSync(dest, "x");
	}, { limit: 2 });
	assert.deepStrictEqual([...r.failed], ["k1"]);
	assert.deepStrictEqual([...r.links.keys()].sort(), ["k0", "k2", "k3"]);

	let t = 0;
	const g = gauge();
	c = copies({ budgetMs: 10, now: () => t });
	r = await c.fetch("album", list, async (it, dest) => { await g.fn(it, dest); t += 6; });
	assert.deepStrictEqual(g.started, ["k0", "k1"], "the third begins past the budget");
	assert.deepStrictEqual([...r.late], ["k2", "k3"]);
	assert.deepStrictEqual([...r.links.keys()], ["k0", "k1"]);
});

test("fetch: an aborted signal starts no more and fails the fetch", async () => {
	const c = copies();
	const g = gauge();
	const ac = new AbortController();
	const fn = async (it, dest) => { await g.fn(it, dest); if (it.key === "k1") { ac.abort(new Error("given up")); } };
	await assert.rejects(c.fetch("album", items(8), fn, { limit: 2, signal: ac.signal }), /given up/);
	assert.ok(g.started.length < 8, "started " + g.started.length);
});

test("fetch sweeps what it did not fetch out of the album's folder; prune removes the folders of albums that are gone", async () => {
	const c = copies();
	const g = gauge();
	await c.fetch("a", items(3), g.fn);
	await c.fetch("b", items(1), g.fn);
	const old = c.file("a", "k2", "p2.jpg");
	assert.ok(fs.existsSync(old));
	await c.fetch("a", items(2), g.fn);
	assert.ok(!fs.existsSync(old), "a copy not among this listing's is removed");
	assert.ok(fs.existsSync(c.file("a", "k0", "p0.jpg")));
	await c.prune(["b"]);
	assert.ok(!fs.existsSync(c.albumDir("a")) && fs.existsSync(c.albumDir("b")));
	await copies().prune(["x"]);      // a folder that is not there is fine
});
