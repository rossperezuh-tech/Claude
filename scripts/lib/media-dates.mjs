// Shared helpers for the media sorters: business names, media types, and
// capture-date detection from filenames and file headers.
// Pure functions over buffers/strings so both the local sorter (reads files)
// and the pCloud sorter (reads byte ranges over HTTP) can use them.

// Keep in sync with prisma/seed.ts
export const BUSINESSES = [
  ["brooklyn-tea-cigs", "Brooklyn Tea Cigs"],
  ["penthouse-yoga", "Penthouse Yoga"],
  ["clean-plate-nyc", "Clean Plate NYC"],
  ["brooklyn-vintage-watches", "Brooklyn Vintage Watches"],
  ["green-shoots-studio", "Green Shoots Studio"],
  ["nativos", "Nativos"],
  ["vesta-nexus-capital", "Vesta - Nexus Capital"],
  ["cre-direct-buying", "CRE Direct Buying"],
  ["steadyhand-ai", "Steadyhand AI Consulting"],
  ["prompt-sherpa", "The Prompt Sherpa"],
  ["all-in-one-health", "All In One Health Shop"],
  ["brooklyn-tiny-farm", "Brooklyn Tiny Farm"],
];

export const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export const BUSINESS_BY_KEY = new Map();
for (const [slug, name] of BUSINESSES) {
  BUSINESS_BY_KEY.set(norm(slug), name);
  BUSINESS_BY_KEY.set(norm(name), name);
}

export const PHOTO_EXT = new Set([
  "jpg", "jpeg", "heic", "heif", "png", "gif", "webp", "tif", "tiff", "bmp", "dng", "raw", "cr2", "nef", "arw",
]);
export const VIDEO_EXT = new Set(["mov", "mp4", "m4v", "avi", "mkv", "3gp", "mts", "webm"]);

export const extOf = (name) => {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
};

export function kindOf(name) {
  const ext = extOf(name);
  if (PHOTO_EXT.has(ext)) return "photo";
  if (VIDEO_EXT.has(ext)) return "video";
  return null;
}

export function human(bytes) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i < 2 ? 0 : 1)} ${u[i]}`;
}

export const validYM = (y, m) => y >= 1990 && y <= new Date().getFullYear() + 1 && m >= 1 && m <= 12;

/** A date embedded in a filename, e.g. "2025-02-14 18.22.01.jpg" or "20250214_182201.jpg". */
export function dateFromName(name) {
  const m = name.match(/(?<!\d)((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?!\d)/);
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  return validYM(y, mo) ? { y, m: mo } : null;
}

/** Parse a TIFF block (the body of EXIF) for DateTimeOriginal, falling back to DateTime. */
export function tiffDate(buf, start) {
  if (start + 8 > buf.length) return null;
  const bo = buf.toString("latin1", start, start + 2);
  if (bo !== "II" && bo !== "MM") return null;
  const le = bo === "II";
  const u16 = (o) => (o + 2 <= buf.length ? (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)) : 0);
  const u32 = (o) => (o + 4 <= buf.length ? (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o)) : 0);
  if (u16(start + 2) !== 42) return null;

  const readIfd = (off) => {
    const tags = new Map();
    const base = start + off;
    const n = u16(base);
    if (n === 0 || n > 500) return tags;
    for (let i = 0; i < n; i++) {
      const e = base + 2 + i * 12;
      if (e + 12 > buf.length) break;
      tags.set(u16(e), u32(e + 8));
    }
    return tags;
  };
  const asDate = (off) => {
    if (off == null) return null;
    const s = buf.toString("latin1", start + off, start + off + 19);
    const m = s.match(/^(\d{4}):(\d{2}):(\d{2})/);
    if (!m) return null;
    return validYM(+m[1], +m[2]) ? { y: +m[1], m: +m[2] } : null;
  };

  const ifd0 = readIfd(u32(start + 4));
  const exifPtr = ifd0.get(0x8769);
  if (exifPtr) {
    const exif = readIfd(exifPtr);
    const d = asDate(exif.get(0x9003)) ?? asDate(exif.get(0x9004));
    if (d) return d;
  }
  return asDate(ifd0.get(0x0132));
}

/** Capture date from the head of a photo file (JPEG / HEIC / TIFF / DNG). */
export function photoDateFromBuffer(buf, ext) {
  if (ext === "jpg" || ext === "jpeg") {
    let p = 2;
    while (p + 4 < buf.length && buf[p] === 0xff) {
      const marker = buf[p + 1];
      const len = buf.readUInt16BE(p + 2);
      if (marker === 0xe1 && buf.toString("latin1", p + 4, p + 10) === "Exif\0\0") return tiffDate(buf, p + 10);
      if (marker === 0xda) break;
      p += 2 + len;
    }
    return null;
  }
  if (ext === "tif" || ext === "tiff" || ext === "dng") return tiffDate(buf, 0);
  if (ext === "heic" || ext === "heif") {
    // the EXIF item sits somewhere near the top; find its TIFF header
    let from = 0;
    for (;;) {
      const i = buf.indexOf("Exif\0\0", from, "latin1");
      if (i < 0) return null;
      const d = tiffDate(buf, i + 6);
      if (d) return d;
      from = i + 6;
    }
  }
  return null;
}

/**
 * Creation time from an MP4/MOV `mvhd` atom anywhere in the buffer
 * (seconds since 1904-01-01 UTC). Scanning rather than walking the atom tree
 * means this works on a chunk from either end of the file.
 */
export function mvhdDateFromBuffer(buf) {
  let from = 0;
  for (;;) {
    const i = buf.indexOf("mvhd", from, "latin1");
    if (i < 0 || i + 20 > buf.length) return null;
    from = i + 4;
    const version = buf[i + 4];
    const secs = version === 1 ? Number(buf.readBigUInt64BE(i + 8)) : buf.readUInt32BE(i + 8);
    if (!secs) continue;
    const d = new Date(Date.UTC(1904, 0, 1) + secs * 1000);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    if (validYM(y, m)) return { y, m };
  }
}

/** Capture date from a header chunk, dispatched on file type. */
export function dateFromBuffer(buf, name, kind) {
  const ext = extOf(name);
  try {
    return kind === "photo" ? photoDateFromBuffer(buf, ext) : mvhdDateFromBuffer(buf);
  } catch {
    return null; // truncated or malformed header
  }
}

export const ym = (d) => `${d.y}-${String(d.m).padStart(2, "0")}`;
