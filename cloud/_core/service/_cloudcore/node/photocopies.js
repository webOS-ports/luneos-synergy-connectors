/* photocopies.js - local copies of photos (or their previews) for the Photos service.
 *
 * The Photos service fetches the links listPhotos gives with no header of its own. A connector
 * whose pictures can only be had with the account's token (Dropbox's and Yandex's previews,
 * WebDAV's every file) fetches them itself, into a folder of its own under /media/internal,
 * and hands file:// links with temporary:true: the service copies each one (only from inside
 * the media root) and removes it. No token or password leaves the connector.
 *
 *   const copies = photoCopies({ dir, budgetMs, now, log, tag });
 *   const { links, late, failed } = await copies.fetch(aid, items, (item, dest) => download(item, dest));
 *
 * items: [{ key, name }] in the order wanted. Each is fetched to <dir>/<hash(aid)>/<hash(key)>-<name>
 * one after the other until budgetMs is spent; links maps key -> "file://..." for those that
 * came down. A fourth argument { limit, signal, progress } fetches up to `limit` at once instead,
 * stops starting more once `signal` aborts (fetch then throws its reason) and tells progress(n)
 * how many are done (pool.js's mapLimit). The keys of those that failed (logged) are in the Set failed, those not begun in
 * time in the Set late (the next listing fetches them). What else is in the album's folder
 * (copies the service never took, of photos it has since had or that are gone) is removed.
 *
 *   copies.file(aid, key, name)   the path a copy has (also for one fetched outside fetch)
 *   copies.prune(aids)            removes the folders of albums not among aids
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const fsp = fs.promises;
const { mapLimit } = require("./pool.js");

const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const safeName = (name) => String(name || "photo.jpg").replace(/[^A-Za-z0-9._-]/g, "_").slice(-100);

function photoCopies({ dir, budgetMs = 240000, now = Date.now, log = console, tag = "photos" }) {
	const albumDir = (aid) => path.join(dir, hash(aid));
	const file = (aid, key, name) => path.join(albumDir(aid), hash(key) + "-" + safeName(name));

	// Removes what is in folder and not in keep (names); a missing folder is fine. Never throws:
	// a copy left over is not worth failing a listing for.
	async function sweep(folder, keep, recursive) {
		let names;
		try { names = await fsp.readdir(folder); } catch (e) { return; }
		for (const name of names) {
			if (keep.has(name)) { continue; }
			try { await fsp.rm(path.join(folder, name), { recursive: !!recursive, force: true }); }
			catch (e) { log.log(tag + ": could not remove " + path.join(folder, name) + ": " + ((e && e.code) || e)); }
		}
	}

	return {
		dir,
		albumDir,
		file,

		async fetch(aid, items, fetchOne, { limit = 1, signal = null, progress = null } = {}) {
			const folder = albumDir(aid);
			const until = now() + budgetMs;
			const links = new Map(), keep = new Set(), late = new Set(), failed = new Set();
			await mapLimit(items, limit, async (item) => {
				if (now() > until) { late.add(item.key); return; }
				const dest = file(aid, item.key, item.name);
				try {
					await fsp.mkdir(folder, { recursive: true, mode: 0o755 });
					await fetchOne(item, dest);
				} catch (e) {
					log.log(tag + ": could not fetch a photo: " + ((e && [e.errorCode, e.status].filter(Boolean).join(" ")) || e));
					failed.add(item.key);
					return;
				}
				keep.add(path.basename(dest));
				links.set(item.key, "file://" + dest);
			}, { signal, progress });
			if (late.size) { log.log(tag + ": " + late.size + " photo(s) left for the next listing (out of time)"); }
			await sweep(folder, keep, false);
			return { links, late, failed };
		},

		prune(aids) { return sweep(dir, new Set(aids.map((a) => path.basename(albumDir(a)))), true); },
	};
}

module.exports = { photoCopies };
