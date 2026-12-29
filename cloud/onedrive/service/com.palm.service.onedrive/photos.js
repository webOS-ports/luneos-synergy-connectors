/* photos.js - OneDrive as a source for the Photos service (com.palm.service.photos).
 *
 * The Photos service finds PHOTO.UPLOAD accounts, calls listAlbums and listPhotos here (by the
 * templateId -> service name switch in its Utils.js), and downloads the photos itself from the
 * links listPhotos gives. It calls with no app id, so both are open, as the stock providers'
 * are; the bus role decides who reaches the service. upload and deletePhoto are the generic
 * ones (_cloudcore/node/commands.js).
 *
 * Graph has no album model, so the Camera Roll special folder is the one album (and a bound on
 * how much is downloaded into /media/internal):
 *   listAlbums { accountId }      -> { albums:[{ aid:"cameraroll", name:"Camera Roll", size:{ images } }] }
 *   listPhotos { accountId, aid } -> { photos:[{ pid, src_big, src_small, caption, type:"image", fileName }] }
 *   getPhoto   { accountId, aid, pid } -> { src_big, fileName }
 * aid is the special folder's name; pid is the driveItem id, which deletePhoto deletes. src_big
 * is the item's @microsoft.graph.downloadUrl (pre-signed, no token needed, short-lived), which
 * the listing carries, so there is no request per photo; getPhoto asks for a fresh one when a
 * photo is opened. src_small is the item's "large" thumbnail (800 px on its longest side, in
 * the photo's own shape; its URL needs no token either), which the same listing carries
 * ($expand=thumbnails): the Photos service then brings down only that, and the picture itself
 * when it is opened. Where there is none (OneDrive for Business does not expand thumbnails in
 * a listing: it is listed again without), src_small is src_big and the photo comes down whole.
 * An account without a Camera Roll (one that never used the mobile app) has an empty album,
 * not an error, for both methods; credentials that cannot be found are still an error.
 */
"use strict";

const ALBUM_FOLDER = "cameraroll";
const ALBUM_NAME = "Camera Roll";
const IMAGE_RE = /\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/i;
const TIMEOUT_MS = 300000;

// A raw driveItem that is an image file (a file facet, an image name).
function isImage(e) {
	return !!(e && e.file && IMAGE_RE.test(e.name || ""));
}

// The https URL of an item's "large" thumbnail, or null.
function largeThumbnail(e) {
	const set = e && Array.isArray(e.thumbnails) ? e.thumbnails[0] : null;
	const url = set && set.large && set.large.url;
	return typeof url === "string" && /^https:\/\//.test(url) ? url : null;
}

// A listing refused for what it asked (a 4xx other than 401, which is the token's, and 429)
const refused = (e) => !!(e && typeof e.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429);

function photoMethods({ adapter, withAccount, errors, log = console }) {
	// The album's raw items, or null when Graph cannot list it. With thumbnails, a listing
	// refused for the $expand is asked again without.
	const unavailable = (what) => (e) => {
		log.log("onedrive: " + what + " - Camera Roll unavailable: " + ((e && (e.status || e.errorCode)) || e));
		return null;
	};
	const items = (s, special, what, thumbnails) => adapter.listSpecialChildren(s, special, { thumbnails })
		.catch((e) => {
			if (!thumbnails || !refused(e)) { throw e; }
			log.log("onedrive: " + what + " - no thumbnails in the listing (" + e.status + "): listing without");
			return adapter.listSpecialChildren(s, special);
		})
		.then((d) => (d && d.value) || [], unavailable(what));

	return {
		listAlbums: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p) => {
			const album = { aid: ALBUM_FOLDER, name: ALBUM_NAME, size: { images: 0 } };
			const { out } = await withAccount(p, (s) => items(s, ALBUM_FOLDER, "listAlbums"));
			if (out) { album.size.images = out.filter(isImage).length; }
			return { albums: [album] };
		} },

		// An image without a download URL is left out.
		listPhotos: { job: true, timeoutMs: TIMEOUT_MS, handler: async (p) => {
			const { out } = await withAccount(p, (s) => items(s, p.aid || ALBUM_FOLDER, "listPhotos", true));
			const photos = (out || []).filter(isImage).map((e) => {
				const url = e["@microsoft.graph.downloadUrl"];
				return { pid: e.id, src_big: url, src_small: largeThumbnail(e) || url, caption: e.name, type: "image", fileName: e.name };
			}).filter((ph) => !!ph.src_big);
			return { photos };
		} },

		// A fresh download URL for one photo, for when it is opened.
		getPhoto: { timeoutMs: TIMEOUT_MS, handler: async (p) => {
			if (p.pid === undefined || p.pid === null || p.pid === "") { throw errors.missingArgs("need pid"); }
			const { out } = await withAccount(p, (s) => adapter.getItem(s, String(p.pid)));
			const url = out && out["@microsoft.graph.downloadUrl"];
			if (typeof url !== "string" || !url) { throw new errors.CloudError("GRAPH_API_ERROR", "OneDrive gave no download URL for " + p.pid); }
			const r = { src_big: url };
			if (out.name) { r.fileName = out.name; }
			return r;
		} },
	};
}

module.exports = Object.assign(photoMethods, { ALBUM_FOLDER, ALBUM_NAME, IMAGE_RE, isImage, largeThumbnail });
