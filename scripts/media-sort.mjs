#!/usr/bin/env node
// Media sorter — organizes a folder of phone photos/videos (e.g. pCloud's
// "Automatic Upload" folder, via the pCloud Drive desktop app) into a clean library:
//
//   Media Library/
//     _Inbox/<Business>/                      <- drop a shoot here, it gets filed under that business
//     Personal/Photos/2026/2026-07/
//     Personal/Videos/2026/2026-07/
//     Business/<Business>/Photos|Videos/2026/2026-07/
//     _Duplicates/                            <- exact copies are parked here, never deleted
//     _Reports/                               <- move manifest (for --undo) + summary per run
//
// Zero dependencies. DRY RUN by default: nothing moves until you pass --apply.
// Nothing is ever deleted.
//
//   node scripts/media-sort.mjs "<source folder>" [--dest "<library folder>"] [--apply]
//   node scripts/media-sort.mjs --init --dest "<library folder>"      create the folder skeleton
//   node scripts/media-sort.mjs --undo "<library>/_Reports/moves-....csv"
//
// Flags: --no-metadata  skip reading EXIF/video headers (faster on a cloud drive; uses
//                       filename dates, then file modified time)

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

import {
  BUSINESSES,
  BUSINESS_BY_KEY,
  dateFromName,
  norm,
  human,
  kindOf,
  photoDateFromBuffer,
  mvhdDateFromBuffer,
} from "./lib/media-dates.mjs";
const LIVE_PHOTO_MAX = 20 * 1024 * 1024; // .mov next to a same-named photo and under this = Live Photo clip
const FULL_HASH_MAX = 64 * 1024 * 1024; // bigger files are compared by size + first/last 4 MB
const RESERVED = ["_Inbox", "_Duplicates", "_Reports"];

// ---------- args ----------

function parseArgs(argv) {
  const out = { source: null, dest: null, apply: false, init: false, metadata: true, undo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--init") out.init = true;
    else if (a === "--no-metadata") out.metadata = false;
    else if (a === "--dest") out.dest = argv[++i];
    else if (a === "--undo") out.undo = argv[++i];
    else if (a === "-h" || a === "--help") out.help = true;
    else if (a.startsWith("--")) fail(`Unknown flag: ${a}`);
    else if (!out.source) out.source = a;
    else fail(`Unexpected argument: ${a}`);
  }
  return out;
}

function fail(msg) {
  console.error(`\n  ${msg}\n\n  Usage: node scripts/media-sort.mjs "<source folder>" [--dest "<library>"] [--apply]\n`);
  process.exit(1);
}

// ---------- helpers ----------



const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

async function* walk(dir, skip = () => false) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skip(full)) yield* walk(full, skip);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

// ---------- date detection ----------

async function readChunk(file, bytes, fromEnd = false, size = 0) {
  const fh = await fsp.open(file, "r");
  try {
    const len = Math.min(bytes, fromEnd ? size : Number.MAX_SAFE_INTEGER);
    const buf = Buffer.alloc(len);
    const start = fromEnd ? Math.max(0, size - len) : 0;
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function photoDate(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!["jpg", "jpeg", "heic", "heif", "tif", "tiff", "dng"].includes(ext)) return null;
  return photoDateFromBuffer(await readChunk(file, 512 * 1024), ext);
}

// MP4 / MOV: creation time lives in moov > mvhd, which sits at the start of the
// file for some encoders and at the end for others (iPhone), so check both.
async function videoDate(file, size) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!["mov", "mp4", "m4v", "3gp"].includes(ext)) return null;
  const head = await readChunk(file, 512 * 1024);
  return mvhdDateFromBuffer(head) ?? mvhdDateFromBuffer(await readChunk(file, 512 * 1024, true, size));
}


async function detectDate(item, useMetadata) {
  const byName = dateFromName(path.basename(item.path));
  if (byName) return { ...byName, source: "filename" };
  if (useMetadata) {
    try {
      const d = item.kind === "photo" ? await photoDate(item.path) : await videoDate(item.path, item.size);
      if (d) return { ...d, source: "metadata" };
    } catch {
      // unreadable header: fall through to modified time
    }
  }
  const mt = new Date(item.mtimeMs);
  return { y: mt.getFullYear(), m: mt.getMonth() + 1, source: "modified-time" };
}

// ---------- duplicate detection ----------

async function fingerprint(file, size) {
  const hash = crypto.createHash("sha1");
  if (size <= FULL_HASH_MAX) {
    await new Promise((resolve, reject) => {
      fs.createReadStream(file).on("data", (c) => hash.update(c)).on("end", resolve).on("error", reject);
    });
  } else {
    const chunk = 4 * 1024 * 1024;
    const fh = await fsp.open(file, "r");
    try {
      const buf = Buffer.alloc(chunk);
      let r = await fh.read(buf, 0, chunk, 0);
      hash.update(buf.subarray(0, r.bytesRead));
      r = await fh.read(buf, 0, chunk, size - chunk);
      hash.update(buf.subarray(0, r.bytesRead));
    } finally {
      await fh.close();
    }
  }
  return `${size}:${hash.digest("hex")}`;
}

// ---------- moving ----------

async function uniqueTarget(target, taken) {
  const { dir, name, ext } = path.parse(target);
  let candidate = target;
  for (let i = 1; taken.has(candidate) || fs.existsSync(candidate); i++) {
    candidate = path.join(dir, `${name}-${i}${ext}`);
  }
  taken.add(candidate);
  return candidate;
}

async function moveFile(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    const [a, b] = await Promise.all([fsp.stat(from), fsp.stat(to)]);
    if (a.size !== b.size) throw new Error(`Copy size mismatch, source left in place: ${from}`);
    await fsp.unlink(from);
  }
}

const csv = (s) => `"${String(s).replace(/"/g, '""')}"`;

function parseCsvLine(line) {
  const out = [];
  const re = /"((?:[^"]|"")*)"(?:,|$)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1].replace(/""/g, '"'));
  return out;
}

// ---------- commands ----------

async function initLibrary(dest) {
  const dirs = [
    ...BUSINESSES.map(([, name]) => path.join(dest, "_Inbox", name)),
    path.join(dest, "Personal", "Photos"),
    path.join(dest, "Personal", "Videos"),
    path.join(dest, "Business"),
    path.join(dest, "_Duplicates"),
    path.join(dest, "_Reports"),
  ];
  for (const d of dirs) await fsp.mkdir(d, { recursive: true });
  console.log(`\n  Library skeleton ready at: ${dest}`);
  console.log(`  Drop business shoots into _Inbox/<Business>/ and re-run the sorter.\n`);
}

async function undo(manifest) {
  const lines = (await fsp.readFile(manifest, "utf8")).split("\n").slice(1).filter(Boolean);
  let restored = 0;
  let skipped = 0;
  for (const line of lines.reverse()) {
    const [from, to] = parseCsvLine(line);
    if (!from || !to || !fs.existsSync(to) || fs.existsSync(from)) {
      skipped++;
      continue;
    }
    await moveFile(to, from);
    restored++;
  }
  console.log(`\n  Undo complete: ${restored} file(s) moved back, ${skipped} skipped.\n`);
}

async function sort(opts) {
  const source = path.resolve(opts.source);
  const dest = path.resolve(opts.dest ?? path.join(path.dirname(source), "Media Library"));
  if (!fs.existsSync(source)) fail(`Source folder not found: ${source}`);
  if (isInside(source, dest)) fail("The source folder can't be inside the library folder.");

  const inbox = path.join(dest, "_Inbox");
  const reserved = RESERVED.map((r) => path.join(dest, r));

  console.log(`\n  Source:  ${source}`);
  console.log(`  Library: ${dest}`);
  console.log(`  Mode:    ${opts.apply ? "APPLY (moving files)" : "DRY RUN (nothing will be moved)"}\n`);

  // 1. Collect candidates (source + inbox) and what is already filed in the library
  const candidates = [];
  const skipped = { count: 0, bytes: 0 };
  const collect = async (root, skip) => {
    for await (const file of walk(root, skip)) {
      const kind = kindOf(file);
      if (!kind) {
        skipped.count++;
        continue;
      }
      const st = await fsp.stat(file);
      const business =
        path.relative(root, file).split(path.sep).slice(0, -1).map((seg) => BUSINESS_BY_KEY.get(norm(seg))).find(Boolean) ?? null;
      candidates.push({ path: file, root, kind, size: st.size, mtimeMs: st.mtimeMs, business });
    }
  };
  await collect(source, (d) => isInside(d, dest));
  if (fs.existsSync(inbox)) await collect(inbox, () => false);

  const existing = [];
  if (fs.existsSync(dest)) {
    for await (const file of walk(dest, (d) => reserved.includes(d))) {
      if (!kindOf(file)) continue;
      const st = await fsp.stat(file);
      existing.push({ path: file, size: st.size });
    }
  }

  if (candidates.length === 0) {
    console.log("  No photos or videos found to sort.\n");
    return;
  }
  console.log(`  Found ${candidates.length} media file(s) to sort (${existing.length} already in the library).`);

  // 2. Duplicates: only hash files whose size collides with another file
  const bySize = new Map();
  for (const f of [...existing, ...candidates]) bySize.set(f.size, (bySize.get(f.size) ?? 0) + 1);
  const seen = new Map(); // fingerprint -> path of the copy we keep
  let hashed = 0;
  for (const f of existing) {
    if (bySize.get(f.size) > 1) {
      seen.set(await fingerprint(f.path, f.size), f.path);
      hashed++;
    }
  }
  // Which copy survives: one filed under a business beats a personal one, then the oldest
  candidates.sort(
    (a, b) => Number(!a.business) - Number(!b.business) || a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path)
  );
  for (const f of candidates) {
    if (bySize.get(f.size) > 1 && f.size > 0) {
      const fp = await fingerprint(f.path, f.size);
      hashed++;
      if (seen.has(fp)) f.duplicateOf = seen.get(fp);
      else seen.set(fp, f.path);
      if (hashed % 200 === 0) process.stdout.write(`\r  Comparing possible duplicates… ${hashed}`);
    }
  }
  if (hashed >= 200) process.stdout.write("\n");

  // 3. Plan a destination for every file
  const photoNames = new Set(
    candidates.filter((c) => c.kind === "photo").map((c) => path.join(path.dirname(c.path), path.parse(c.path).name).toLowerCase())
  );
  const photoDates = new Map(); // photo stem -> date, so a Live Photo clip follows its photo
  const taken = new Set();
  const plan = [];
  let n = 0;
  const ordered = [...candidates].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "photo" ? -1 : 1));
  for (const f of ordered) {
    if (++n % 250 === 0) process.stdout.write(`\r  Reading dates… ${n}/${candidates.length}`);
    const business = f.business;

    if (f.duplicateOf) {
      plan.push({ ...f, to: await uniqueTarget(path.join(dest, "_Duplicates", path.basename(f.path)), taken) });
      continue;
    }
    // Live Photo clip: short .mov beside a photo with the same name stays with the photo
    const stem = path.join(path.dirname(f.path), path.parse(f.path).name).toLowerCase();
    const live = f.kind === "video" && f.size <= LIVE_PHOTO_MAX && photoNames.has(stem);
    const date = (live && photoDates.get(stem)) || (await detectDate(f, opts.metadata));
    if (f.kind === "photo") photoDates.set(stem, date);
    f.date = date;
    f.live = live;
    const bucket = f.kind === "photo" || live ? "Photos" : "Videos";
    const ym = `${date.y}-${String(date.m).padStart(2, "0")}`;
    const base = business ? path.join(dest, "Business", business) : path.join(dest, "Personal");
    plan.push({ ...f, to: await uniqueTarget(path.join(base, bucket, String(date.y), ym, path.basename(f.path)), taken) });
  }
  if (candidates.length >= 250) process.stdout.write("\n");

  // 4. Summary
  const keep = plan.filter((p) => !p.duplicateOf);
  const dupes = plan.filter((p) => p.duplicateOf);
  const sum = (arr) => arr.reduce((t, x) => t + x.size, 0);
  const photos = keep.filter((p) => p.kind === "photo");
  const videos = keep.filter((p) => p.kind === "video" && !p.live);
  const lines = [];
  const say = (s = "") => lines.push(s);

  say(`  Photos:      ${String(photos.length).padStart(6)}   ${human(sum(photos))}`);
  say(`  Videos:      ${String(videos.length).padStart(6)}   ${human(sum(videos))}`);
  say(`  Duplicates:  ${String(dupes.length).padStart(6)}   ${human(sum(dupes))}  -> parked in _Duplicates (safe to delete after a look)`);
  if (skipped.count) say(`  Ignored:     ${String(skipped.count).padStart(6)}   non-media files left where they are`);

  say("\n  By year:");
  const years = new Map();
  for (const p of keep) {
    const y = years.get(p.date.y) ?? { n: 0, bytes: 0 };
    y.n++;
    y.bytes += p.size;
    years.set(p.date.y, y);
  }
  for (const [y, v] of [...years].sort((a, b) => b[0] - a[0])) say(`    ${y}   ${String(v.n).padStart(6)} files   ${human(v.bytes)}`);

  const biz = new Map();
  for (const p of keep) if (p.business) biz.set(p.business, (biz.get(p.business) ?? 0) + 1);
  if (biz.size) {
    say("\n  Filed under a business:");
    for (const [b, c] of biz) say(`    ${b}: ${c}`);
  }

  const sources = new Map();
  for (const p of keep) sources.set(p.date.source, (sources.get(p.date.source) ?? 0) + 1);
  say("\n  Date taken from:");
  for (const [s, c] of sources) say(`    ${s}: ${c}`);
  if (sources.get("modified-time")) say("    (modified-time is the least reliable; spot-check those folders)");

  const big = [...videos].sort((a, b) => b.size - a.size).slice(0, 15);
  if (big.length) {
    say("\n  Largest videos (the usual storage hogs):");
    for (const v of big) say(`    ${human(v.size).padStart(9)}   ${path.relative(source, v.path).startsWith("..") ? v.path : path.relative(source, v.path)}`);
  }
  console.log("\n" + lines.join("\n") + "\n");

  if (!opts.apply) {
    console.log("  Sample of planned moves:");
    for (const p of plan.slice(0, 8)) console.log(`    ${path.basename(p.path)}  ->  ${path.relative(dest, p.to)}`);
    console.log(`\n  Dry run only. Re-run with --apply to move ${plan.length} file(s).\n`);
    return;
  }

  // 5. Apply, writing the manifest as we go so a crash can still be undone
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const reports = path.join(dest, "_Reports");
  await fsp.mkdir(reports, { recursive: true });
  const manifestPath = path.join(reports, `moves-${stamp}.csv`);
  const manifest = await fsp.open(manifestPath, "w");
  await manifest.write("from,to,duplicate_of\n");
  let moved = 0;
  const failed = [];
  for (const p of plan) {
    try {
      await moveFile(p.path, p.to);
      await manifest.write(`${csv(p.path)},${csv(p.to)},${csv(p.duplicateOf ?? "")}\n`);
      moved++;
      if (moved % 100 === 0) process.stdout.write(`\r  Moved ${moved}/${plan.length}`);
    } catch (err) {
      failed.push(`${p.path}: ${err.message}`);
    }
  }
  await manifest.close();
  await fsp.writeFile(path.join(reports, `summary-${stamp}.txt`), lines.join("\n") + "\n");
  console.log(`\r  Moved ${moved}/${plan.length} file(s).`);
  if (failed.length) {
    console.log(`\n  ${failed.length} file(s) could not be moved and were left in place:`);
    for (const f of failed.slice(0, 20)) console.log(`    ${f}`);
  }
  console.log(`\n  Undo this run any time with:\n    node scripts/media-sort.mjs --undo "${manifestPath}"\n`);
  if (failed.length) process.exitCode = 1;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) fail("Media sorter");
else if (opts.undo) await undo(path.resolve(opts.undo));
else if (opts.init) {
  if (!opts.dest) fail("--init needs --dest \"<library folder>\"");
  await initLibrary(path.resolve(opts.dest));
} else if (!opts.source) fail("Tell me which folder to sort.");
else await sort(opts);
