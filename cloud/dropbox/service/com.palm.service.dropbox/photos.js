/* photos.js - Dropbox as a source for the Photos service (com.palm.service.photos).
 *
 * The Photos service finds PHOTO.UPLOAD accounts, calls listAlbums and listPhotos here (by the
 * templateId -> service name switch in its Utils.js), and downloads the photos itself from the
 * links listPhotos gives. It calls with no app id, so both are open, as the stock providers'
 * are; the bus role decides who reaches the service. upload and deletePhoto are the generic
 * ones (_cloudcore/node/commands.js).
 *
 * One Dropbox folder is one album, to bound how much is downloaded into /media/internal:
 *   listAlbums { accountId }      -> { albums:[{ aid:"/Camera Uploads", name, size:{ images } }] }
 *   listPhotos { accountId, aid, have? } -> { photos:[{ pid, src_big, src_small, caption, type:"image",
 *                                           fileName, temporary? }] }
 *   getPhoto   { accountId, aid, pid }   -> { src_big, fileName }
 * pid is the Dropbox file id ("id:..."), which deletePhoto hands to delete_v2. src_big is a
 * temporary link (no token, ~4 h), asked for Config.CONCURRENCY at a time; fileName keeps the real
 * name and extension, which the link does not have.
 *
 * src_small is a preview where Dropbox makes one (Config.PREVIEW_RE, up to PREVIEW_MAX_BYTES):
 * files/get_thumbnail_v2 at PREVIEW_SIZE in bestfit, which keeps the photo's shape. It needs
 * the token, so it is fetched here into PHOTO_TMP_DIR (_cloudcore photocopies.js) and handed
 * as a file:// link with temporary:true. The Photos service then brings down only the preview,
 * and the picture itself when it is opened, through getPhoto. A photo without a preview (HEIC,
 * one over 20 MB, one whose preview failed) has src_small = src_big and comes down whole, as
 * before. Previews not begun within PHOTO_FETCH_BUDGET_MS are left out for the next listing.
 * `have` lists the pids the caller has already: they are listed with no links (nothing is
 * asked of Dropbox for them), so a large album costs one listing once it is here.
 */
"use strict";

const ALBUM_PATH = "/Camera Uploads";
const ALBUM_NAME = "Camera Uploads";
const IMAGE_RE = /\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/i;
const TIMEOUT_MS = 300000;

// A raw list_folder entry (".tag", name) that is an image file.
function isImage(e) {
	return !!(e && e[".tag"] === "file" && IMAGE_RE.test(e.name || ""));
}

// An image Dropbox makes a preview of: one of its types, and not over its size limit.
function canPreview(config, e) {
	const re = config.PREVIEW_RE || /\.(jpe?g|png|tiff?|gif|webp|ppm|bmp)$/i;
	return re.test(e.name || "") && !(e.size > (config.PREVIEW_MAX_BYTES || 20 * 1024 * 1024));
}

function photoMethods({ config = {}, adapter, withAccount, mapLimit, photoCopies, errors, log = console }) {
	const previews = () => photoCopies({ dir: config.PHOTO_TMP_DIR || "/media/internal/.dropbox-previews",
		budgetMs: config.PHOTO_FETCH_BUDGET_MS || 240000, log, tag: "dropbox" });
	return {
		// The album is always there: a folder that is missing (path/not_found) or cannot be listed
		// shows as 0 images, so the source still appears in Photos. Credentials that cannot be
		// found are still an error.
		listAlbums: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p) => {
			const album = { aid: ALBUM_PATH, name: ALBUM_NAME, size: { images: 0 } };
			const { out } = await withAccount(p, async (s) => {
				try { return await adapter.listFolderRaw(s, ALBUM_PATH); }
				catch (e) { log.log("dropbox: listAlbums - " + ALBUM_PATH + " unavailable: " + ((e && (e.status || e.errorCode)) || e)); return null; }
			});
			if (out) { album.size.images = (out.entries || []).filter(isImage).length; }
			return { albums: [album] };
		} },

		// A photo whose link cannot be had is left out; the listing failing fails the call.
		// The previews one after the other (photocopies.js), then the links, Config.CONCURRENCY
		// at a time.
		listPhotos: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p, ctx = {}) => {
			const aid = p.aid || ALBUM_PATH;
			const have = new Set(Array.isArray(p.have) ? p.have.map(String) : []);
			const { out } = await withAccount(p, async (s) => {
				const images = ((await adapter.listFolderRaw(s, aid)).entries || []).filter(isImage);
				const wanted = images.filter((e) => !have.has(String(e.id)) && canPreview(config, e))
					.map((e) => ({ key: String(e.id), name: e.name, path: e.path_lower }));
				const { links, late } = await previews().fetch(aid, wanted,
					(it, dest) => adapter.downloadThumbnail(s, it.path, config.PREVIEW_SIZE || "w1024h768", dest));
				const photos = await mapLimit(images, config.CONCURRENCY, async (e) => {
					const photo = { pid: e.id, caption: e.name, type: "image", fileName: e.name };
					if (have.has(String(e.id))) { return photo; }
					if (late.has(String(e.id))) { return null; }
					let link = null;
					try { link = ((await adapter.getTemporaryLink(s, e.path_lower)) || {}).link || null; }
					catch (err) { link = null; }
					if (!link) { log.log("dropbox: listPhotos - no temporary link for " + e.path_lower); return null; }
					const preview = links.get(String(e.id));
					return Object.assign(photo, preview ? { src_big: link, src_small: preview, temporary: true } :
						{ src_big: link, src_small: link });
				}, { signal: ctx.signal, progress: ctx.progress && ((n) => ctx.progress({ photos: n })) });
				return photos.filter(Boolean);
			});
			return { photos: out };
		} },

		// A fresh temporary link to one photo's picture, for when it is opened.
		getPhoto: { timeoutMs: TIMEOUT_MS, handler: async (p) => {
			if (p.pid === undefined || p.pid === null || p.pid === "") { throw errors.missingArgs("need pid"); }
			const { out } = await withAccount(p, (s) => adapter.getTemporaryLink(s, String(p.pid)));
			if (!out || !out.link) { throw new errors.CloudError("DROPBOX_API_ERROR", "Dropbox gave no link for " + p.pid); }
			const r = { src_big: out.link };
			if (out.metadata && out.metadata.name) { r.fileName = out.metadata.name; }
			return r;
		} },
	};
}

module.exports = Object.assign(photoMethods, { ALBUM_PATH, ALBUM_NAME, IMAGE_RE, isImage, canPreview });