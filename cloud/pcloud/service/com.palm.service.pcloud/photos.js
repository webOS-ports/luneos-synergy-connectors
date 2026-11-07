/* photos.js - pCloud as a source for the Photos service (com.palm.service.photos).
 *
 * The Photos service finds PHOTO.UPLOAD accounts, calls listAlbums and listPhotos here (by the
 * templateId -> service name switch in its Utils.js), and downloads the photos itself from the
 * links listPhotos gives. It calls with no app id, so both are open, as the stock providers'
 * are; the bus role decides who reaches the service. upload and deletePhoto are the generic
 * ones (_cloudcore/node/commands.js).
 *
 * pCloud has no photo or album API, so one folder is one album, to bound how much is
 * downloaded into /media/internal: ALBUM_FOLDER (the folderid, 0 = the root), named ALBUM_NAME.
 *   listAlbums { accountId }      -> { albums:[{ aid:0, name:"pCloud", size:{ images } }] }
 *   listPhotos { accountId, aid, have? } -> { photos:[{ pid, src_big, src_small, caption, type:"image", fileName }] }
 *   getPhoto   { accountId, aid, pid }   -> { src_big }
 * pid is the numeric fileid, which deletePhoto hands to deletefile. src_big is a getfilelink URL
 * (no token, short-lived), asked for Config.CONCURRENCY at a time; getPhoto asks for a fresh one when a
 * photo is opened. fileName keeps the real name and extension, which the link does not have.
 * src_small is a preview where pCloud makes one (the listing's thumb:true): getthumbslinks at
 * Config.PREVIEW_SIZE without crop, which keeps the photo's shape, PREVIEW_BATCH files a call;
 * its links need no token either. The Photos service then brings down only the preview, and the
 * picture itself when it is opened. Without one (or when getthumbslinks fails) src_small is
 * src_big and the photo comes down whole, as before. `have` lists the pids the caller has
 * already: they are listed with no links, and nothing is asked of pCloud for them. A folder that
 * cannot be listed is 0 images and no photos, as before; credentials that cannot be found are
 * still an error.
 */
"use strict";

const ALBUM_FOLDER = 0;
const ALBUM_NAME = "pCloud";
const IMAGE_RE = /\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/i;
const TIMEOUT_MS = 300000;

// A RAW listfolder entry that is an image: not a folder, and an image/* contenttype or name.
function isImage(e) {
	if (!e || e.isfolder) { return false; }
	if (e.contenttype && /^image\//i.test(e.contenttype)) { return true; }
	return IMAGE_RE.test(e.name || "");
}

const contentsOf = (data) => ((data && data.metadata && Array.isArray(data.metadata.contents)) ? data.metadata.contents : []);
const why = (e) => (e && (e.result || e.status || e.errorCode)) || e;

function photoMethods({ config = {}, adapter, withAccount, mapLimit, errors, log = console }) {
	// The preview links of the images pCloud makes a thumb of, PREVIEW_BATCH at a time; a batch
	// that fails has none (its photos come down whole).
	async function previews(s, images) {
		const ids = images.filter((e) => e.thumb === true).map((e) => String(e.fileid));
		const out = new Map(), batch = config.PREVIEW_BATCH || 100;
		for (let i = 0; i < ids.length; i += batch) {
			try {
				for (const [id, link] of await adapter.getThumbLinks(s, ids.slice(i, i + batch), config.PREVIEW_SIZE || "1024x1024")) { out.set(id, link); }
			} catch (e) { log.log("pcloud: listPhotos - no previews for " + Math.min(batch, ids.length - i) + " photo(s): " + why(e)); }
		}
		return out;
	}

	return {
		listAlbums: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p) => {
			const album = { aid: ALBUM_FOLDER, name: ALBUM_NAME, size: { images: 0 } };
			const { out } = await withAccount(p, async (s) => {
				try { return await adapter.listFolderRaw(s, ALBUM_FOLDER); }
				catch (e) { log.log("pcloud: listAlbums - folder " + ALBUM_FOLDER + " unavailable: " + why(e)); return null; }
			});
			if (out) { album.size.images = contentsOf(out).filter(isImage).length; }
			return { albums: [album] };
		} },

		// A photo whose link cannot be had is left out. The links, Config.CONCURRENCY at a time.
		listPhotos: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p, ctx = {}) => {
			const aid = (p.aid !== undefined && p.aid !== null) ? p.aid : ALBUM_FOLDER;
			const { out } = await withAccount(p, async (s) => {
				let data;
				try { data = await adapter.listFolderRaw(s, aid); }
				catch (e) { log.log("pcloud: listPhotos - folder " + aid + " unavailable: " + why(e)); return []; }
				const images = contentsOf(data).filter(isImage);
				const have = new Set(Array.isArray(p.have) ? p.have.map(String) : []);
				const thumbs = await previews(s, images.filter((e) => !have.has(String(e.fileid))));
				const photos = await mapLimit(images, config.CONCURRENCY, async (e) => {
					const photo = { pid: e.fileid, caption: e.name, type: "image", fileName: e.name };
					if (have.has(String(e.fileid))) { return photo; }
					let link = null;
					try { link = ((await adapter.getFileLink(s, e.fileid)) || {}).url || null; }
					catch (err) { link = null; }
					if (!link) { log.log("pcloud: listPhotos - no link for fileid " + e.fileid); return null; }
					return Object.assign(photo, { src_big: link, src_small: thumbs.get(String(e.fileid)) || link });
				}, { signal: ctx.signal, progress: ctx.progress && ((n) => ctx.progress({ photos: n })) });
				return photos.filter(Boolean);
			});
			return { photos: out };
		} },

		// A fresh link to one photo's picture, for when it is opened.
		getPhoto: { timeoutMs: TIMEOUT_MS, handler: async (p) => {
			if (p.pid === undefined || p.pid === null || p.pid === "") { throw errors.missingArgs("need pid"); }
			const { out } = await withAccount(p, (s) => adapter.getFileLink(s, p.pid));
			return { src_big: out.url };
		} },
	};
}

module.exports = Object.assign(photoMethods, { ALBUM_FOLDER, ALBUM_NAME, IMAGE_RE, isImage });
