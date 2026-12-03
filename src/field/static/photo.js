// Makes a phone camera photo small enough for a poor connection, entirely on the phone:
//   full copy  : longest side at most 2560 px, WebP (JPEG if this browser cannot write WebP), ~300-500 KB,
//                and never more than MAX_BYTES (see below)
//   thumbnail  : about 160 px, ~5-10 KB, kept on the phone after the server has the full photo
// Drawing onto a canvas also removes the EXIF data (camera model, GPS) from the copy.
export const MAX_SIDE = 2560;
export const THUMB_SIDE = 160;
// Upper limit for one photo. Field staff upload over slow, expensive 3G: 900 KB takes about 18 s at
// 400 kbps and about 72 s on a weak 100 kbps signal, well inside the 3-minute upload timeout in sync.js,
// so a photo can't get stuck retrying forever. (It was 2.5 MB: up to ~200 s on a weak signal, and
// anything over 1 MB was refused by the server's proxy before a fix in .platform/nginx.) Most photos
// are 300-500 KB and never reach this limit; only very detailed shots, or phones that must use JPEG,
// get squeezed. The server still accepts up to 3 MB, so older photos already saved on a phone upload fine.
export const MAX_BYTES = 900 * 1024;

const fit = (w, h, max) => {
  const k = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
};

const readAsDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

// Returns something drawable with .width/.height, with the camera's rotation already applied.
async function decode(file) {
  if ("createImageBitmap" in self) {
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { /* fall through */ }
  }
  // Older browsers: via a data: URL (the page's security policy does not allow blob: images).
  const img = new Image();
  img.src = await readAsDataUrl(file);
  await img.decode();
  return img;
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encode(source, w, h, quality) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // JPEG has no transparency
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  let blob = await toBlob(canvas, "image/webp", quality);
  // A browser that cannot encode WebP silently returns PNG: detect that and use JPEG instead.
  if (!blob || blob.type !== "image/webp") blob = await toBlob(canvas, "image/jpeg", Math.min(0.9, quality + 0.1));
  canvas.width = canvas.height = 0; // free the memory at once (low-end phones)
  return blob;
}

// file -> { blob, mime, width, height, bytes, thumb (data: URL) }
export async function processImage(file) {
  const bmp = await decode(file);
  try {
    let { w, h } = fit(bmp.width, bmp.height, MAX_SIDE);
    let quality = 0.75;
    let blob = await encode(bmp, w, h, quality);
    // A very detailed picture is still too big: lower the quality twice, then shrink the size by a
    // quarter each round (2560 -> 1920 -> 1440 -> 1080 -> 810 px). By then any photo is far under MAX_BYTES.
    for (let i = 0; i < 6 && blob.size > MAX_BYTES; i++) {
      if (i < 2) quality -= 0.15; else ({ w, h } = { w: Math.round(w * 0.75), h: Math.round(h * 0.75) });
      blob = await encode(bmp, w, h, quality);
    }
    const t = fit(bmp.width, bmp.height, THUMB_SIDE);
    const thumb = await readAsDataUrl(await encode(bmp, t.w, t.h, 0.5));
    return { blob, mime: blob.type, width: w, height: h, bytes: blob.size, thumb };
  } finally {
    bmp.close?.();
  }
}
