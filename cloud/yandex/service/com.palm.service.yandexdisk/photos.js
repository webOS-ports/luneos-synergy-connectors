/* photos.js - Yandex Disk as a source for the Photos service (com.palm.service.photos).
 *
 * The Photos service finds PHOTO.UPLOAD accounts, calls listAlbums and listPhotos here, and
 * downloads the photos itself from the links listPhotos gives. It calls with no app id, so both
 * are open; the bus role decides who reaches the service. upload and deletePhoto are the
 * generic ones (_cloudcore/node/commands.js; the album folder is adapter.ensureAlbumFolder).
 *
 *   listAlbums { accountId }      -> { albums:[{ aid, name, size:{ images } }] }
 *   listPhotos { accountId, aid, have? } -> { photos:[{ pid, src_big, src_small, caption, type:"image",
 *                                           fileName, temporary? }] }
 *   getPhoto   { accountId, aid, pid }   -> { src_big }
 *
 * One folder is one album: Yandex's own camera-uploads folder (system_folders.photostream) when
 * it is there, else disk:/<Config.PHOTO_ALBUM_NAME> (adapter.resolvePhotoAlbum). aid is its path
 * without "disk:/" and without a "/" at the end: the Photos service makes a local folder
 * "<aid>-<name>" with a non-recursive mkdir; listPhotos and upload take it back as disk:/<aid>.
 * pid is the photo's "disk:/.." path; src_big its signed download href, asked for
 * Config.CONCURRENCY at a time (getPhoto asks for a fresh one when a photo is opened); fileName
 * keeps the real name and extension.
 *
 * src_small is the preview Yandex lists for the photo (preview_size Config.PREVIEW_SIZE, which
 * keeps its shape; Yandex lists one only for the image types it previews). It can only be
 * fetched with the token, so it is fetched here into PHOTO_TMP_DIR (_cloudcore photocopies.js)
 * and handed as a file:// link with temporary:true; the Photos service then brings down only
 * that, and the picture itself when it is opened. A photo without one, or whose preview failed,
 * has src_small = src_big and comes down whole, as before. Previews not begun within
 * PHOTO_FETCH_BUDGET_MS are left out for the next listing. `have` lists the pids the caller has
 * already: they are listed with no links, and nothing is asked of Yandex for them.
 */
"use strict";

const IMAGE_RE = /\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/i;
const TIMEOUT_MS = 300000;

// A listFolder entry that is an image file (Yandex gives mime_type; the name otherwise).
function isImage(e) {
	if (!e || e.type !== "file") { return false; }
	if (e.mimeType && /^image\//i.test(e.mimeType)) { return true; }
	return IMAGE_RE.test(e.name || "");
}

function photoMethods({ config = {}, adapter, withAccount, mapLimit, photoCopies, errors, log = console }) {
	const previews = () => photoCopies({ dir: config.PHOTO_TMP_DIR || "/media/internal/.yandex-previews",
		budgetMs: config.PHOTO_FETCH_BUDGET_MS || 240000, log, tag: "yandex" });
	return {
		// The album is always there: a folder that is missing or cannot be listed shows as 0
		// images. Credentials that cannot be found are still an error.
		listAlbums: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p) => {
			const { out } = await withAccount(p, async (s) => {
				const album = await adapter.resolvePhotoAlbum(s);
				let entries = [];
				try { entries = (await adapter.listFolder(s, album.path)).entries || []; }
				catch (e) { log.log("yandex: listAlbums - " + album.path + " unavailable: " + ((e && (e.status || e.errorCode)) || e)); }
				return { album, images: entries.filter(isImage).length };
			});
			const aid = String(out.album.path).replace(/^disk:\//, "").replace(/\/+$/, "");
			return { albums: [{ aid, name: out.album.name, size: { images: out.images } }] };
		} },

		// No aid is no photos. A photo whose link cannot be had is left out; the listing failing
		// fails the call. The links, Config.CONCURRENCY at a time.
		listPhotos: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p, ctx = {}) => {
			if (p.aid === undefined || p.aid === null || p.aid === "") { return { photos: [] }; }
			const have = new Set(Array.isArray(p.have) ? p.have.map(String) : []);
			const { out } = await withAccount(p, async (s) => {
				const { entries } = await adapter.listFolder(s, p.aid, { previewSize: config.PREVIEW_SIZE || "XXL" });
				const images = (entries || []).filter(isImage);
				const wanted = images.filter((e) => !have.has(String(e.path)) && e.preview)
					.map((e) => ({ key: String(e.path), name: e.name, url: e.preview }));
				const { links, late } = await previews().fetch(String(p.aid), wanted, (it, dest) => adapter.downloadPreview(s, it.url, dest));
				const photos = await mapLimit(images, config.CONCURRENCY, async (e) => {
					const photo = { pid: e.path, caption: e.name, type: "image", fileName: e.name };
					if (have.has(String(e.path))) { return photo; }
					if (late.has(String(e.path))) { return null; }
					let link = null;
					try { link = (await adapter.getTemporaryLink(s, e.path)).link || null; }
					catch (err) { link = null; }
					if (!link) { log.log("yandex: listPhotos - no temporary link for " + e.path); return null; }
					const preview = links.get(String(e.path));
					return Object.assign(photo, preview ? { src_big: link, src_small: preview, temporary: true } :
						{ src_big: link, src_small: link });
				}, { signal: ctx.signal, progress: ctx.progress && ((n) => ctx.progress({ photos: n })) });
				return photos.filter(Boolean);
			});
			return { photos: out };
		} },

		// A fresh download href for one photo, for when it is opened.
		getPhoto: { timeoutMs: TIMEOUT_MS, handler: async (p) => {
			if (p.pid === undefined || p.pid === null || p.pid === "") { throw errors.missingArgs("need pid"); }
			const { out } = await withAccount(p, (s) => adapter.getTemporaryLink(s, String(p.pid)));
			return { src_big: out.link };
		} },
	};
}

module.exports = Object.assign(photoMethods, { IMAGE_RE, isImage });
