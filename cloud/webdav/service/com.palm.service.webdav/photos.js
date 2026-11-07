/* photos.js - a WebDAV folder as a source for the Photos service (com.palm.service.photos).
 *
 * The Photos service finds PHOTO.UPLOAD accounts, calls listAlbums and listPhotos here (by the
 * templateId -> service name switch in its Utils.js) and copies the photos from the links
 * listPhotos gives. It calls with no app id, so both are open, as the stock providers' are; the
 * bus role decides who reaches the service. upload and deletePhoto are the generic ones
 * (_cloudcore/node/commands.js), with ensureAlbumFolder making "<photo folder>/Camera Uploads/".
 *
 *   listAlbums { accountId }      -> { albums:[{ aid:<folder locator>, name, size:{ images } }] }
 *     The photo folder ("/Photos/" unless the account names another) when it holds images,
 *     then every folder in it that does (adapter.photoAlbums). With none at all (or a folder
 *     that cannot be read), one empty album named PHOTO_ALBUM_NAME with aid "", so the source
 *     still shows in Photos; the first upload makes it.
 *   listPhotos { accountId, aid, have? } -> { photos:[{ pid, src_big, src_small, caption, type:"image",
 *                                           fileName, temporary }] }
 *   getPhoto   { accountId, aid, pid }   -> { src_big, fileName, temporary:true }
 *     The Photos service fetches photo URLs with no header, and WebDAV wants the password on
 *     every request (a URL with user:password@ in it is refused by fetch, and would put the
 *     password in the Photos service's hands). So each image is downloaded to
 *     PHOTO_TMP_DIR/<aid>/ first and the links are file:// paths, as cloud/mega's are; each is
 *     temporary:true, which tells the Photos service to remove it once it has its own copy.
 *     `have` lists the pids the caller has already: those are not downloaded, their copy is
 *     removed, and their link names a file that is not there. Copies of images the album no
 *     longer has go too, and listAlbums removes the folders of albums that are gone. An image
 *     that cannot be had is left out, and so is every one after PHOTO_FETCH_BUDGET_MS: the
 *     next sync fetches them. The listing failing fails the call. No aid: no photos.
 *
 *     On Nextcloud, an image Nextcloud has a preview of (nc:has-preview) comes down as that
 *     preview instead (/index.php/core/preview, Config.PREVIEW_PX square with a=1, so in the
 *     photo's own shape): src_small is its copy, and src_big the file:// path getPhoto will put
 *     the picture at, so the Photos service brings down only the preview, and the picture when
 *     it is opened. A preview that fails is the whole file, as before.
 *   getPhoto fetches the picture itself to its file:// path, temporary:true, for when it is opened.
 */
"use strict";

const fsp = require("node:fs").promises;
const path = require("node:path");
const { isImage } = require("./adapter.js");

const TIMEOUT_MS = 300000;
const PHOTO_DIR = "/media/internal/.webdav-photos";
const BUDGET_MS = 240000;
// The key a picture fetched by getPhoto is kept under, beside the album's previews.
const ORIGINAL = (pid) => "original:" + pid;

function photoMethods({ config, adapter, withAccount, mapLimit, photoCopies, errors, log = console, now = Date.now }) {
	const albumName = () => config.PHOTO_ALBUM_NAME || "Camera Uploads";
	const copies = () => photoCopies({ dir: config.PHOTO_TMP_DIR || PHOTO_DIR,
		budgetMs: config.PHOTO_FETCH_BUDGET_MS || BUDGET_MS, now, log, tag: "webdav" });
	const link = (file) => "file://" + file;
	return {
		listAlbums: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p, ctx = {}) => {
			const { out } = await withAccount(p, async (s) => {
				try {
					return await adapter.photoAlbums(s, log, { mapLimit, signal: ctx.signal,
						progress: ctx.progress && ((n) => ctx.progress({ folders: n })) });
				}
				catch (e) { log.log("webdav: listAlbums - photo folder unavailable: " + ((e && (e.status || e.errorCode)) || e)); return null; }
			});
			// Only a folder that could be read says which albums are gone.
			if (out) { await copies().prune(out.map((a) => a.aid)); }
			const albums = (out || []).map((a) => ({ aid: a.aid, name: a.name, size: { images: a.images || 0 } }));
			return { albums: albums.length ? albums : [{ aid: "", name: albumName(), size: { images: 0 } }] };
		} },

		// The downloads, Config.CONCURRENCY at a time.
		listPhotos: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p, ctx = {}) => {
			if (p.aid === undefined || p.aid === null || p.aid === "") { return { photos: [] }; }
			const have = new Set(Array.isArray(p.have) ? p.have.map(String) : []);
			const c = copies();
			const { out } = await withAccount(p, async (s) => {
				const entries = (((await adapter.listFolder(s, p.aid, { previews: true })) || {}).entries || []).filter(isImage);
				const previews = new Set();      // the keys whose copy is a preview
				const wanted = entries.filter((e) => !have.has(String(e.id))).map((e) => ({ key: String(e.id), name: e.name, e }));
				const { links } = await c.fetch(p.aid, wanted, async (it, dest) => {
					if (it.e.hasPreview && it.e.fileId) {
						try {
							await adapter.photoPreviewToLocal(s, it.e.fileId, config.PREVIEW_PX || 1024, dest);
							previews.add(it.key);
							return;
						} catch (err) { log.log("webdav: listPhotos - no preview, the whole photo: " + ((err && (err.errorCode + " " + (err.status || ""))) || err)); }
					}
					await adapter.photoToLocal(s, it.e.id, dest);
				}, { limit: config.CONCURRENCY, signal: ctx.signal,
					progress: ctx.progress && ((n) => ctx.progress({ photos: n })) });
				const photos = [];
				for (const e of entries) {
					const photo = { pid: e.id, caption: e.name, type: "image", fileName: e.name };
					const own = link(c.file(p.aid, e.id, e.name));
					if (have.has(String(e.id))) { photos.push(Object.assign(photo, { src_big: own, src_small: own })); continue; }
					const got = links.get(String(e.id));
					if (!got) { continue; }      // failed, or left for the next sync
					photos.push(Object.assign(photo, previews.has(String(e.id)) ?
						{ src_big: link(c.file(p.aid, ORIGINAL(e.id), e.name)), src_small: got, temporary: true } :
						{ src_big: got, src_small: got, temporary: true }));
				}
				return photos;
			});
			return { photos: out };
		} },

		// The picture itself, fetched to the file:// path listPhotos named, for when it is opened.
		getPhoto: { timeoutMs: TIMEOUT_MS, handler: async (p) => {
			if (p.pid === undefined || p.pid === null || p.pid === "") { throw errors.missingArgs("need pid"); }
			const pid = String(p.pid);
			const file = copies().file(p.aid === undefined || p.aid === null ? "" : p.aid, ORIGINAL(pid), path.posix.basename(pid));
			await withAccount(p, async (s) => {
				await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
				return adapter.photoToLocal(s, pid, file);
			});
			return { src_big: link(file), fileName: path.posix.basename(pid), temporary: true };
		} },
	};
}

module.exports = Object.assign(photoMethods, { PHOTO_DIR, ORIGINAL });
