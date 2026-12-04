#!/usr/bin/env node
// pCloud media sorter — organizes photos and videos INSIDE your pCloud account
// over pCloud's API. No desktop app, no syncing, nothing downloaded: the files
// never leave pCloud, the script just tells pCloud where to move them.
//
//   Media Library/
//     _Inbox/<Business>/            <- drop a shoot here, next run files it under that business
//     Personal/Photos/2026/2026-07/
//     Personal/Videos/2026/2026-07/
//     Business/<Business>/Photos|Videos/2026/2026-07/
//     _Duplicates/                  <- exact copies parked here, never deleted
//
// Zero dependencies (Node 18+). DRY RUN by default. Nothing is ever deleted.
//
//   node scripts/pcloud-sort.mjs --login
//   node scripts/pcloud-sort.mjs --source "/Automatic Upload"
//   node scripts/pcloud-sort.mjs --source "/Automatic Upload" --apply
//   node scripts/pcloud-sort.mjs --undo media-reports/pcloud-moves-....csv
//
// Auth: PCLOUD_TOKEN env var, or --token <token>, or --login to get one.
// Flags:
//   --dest <path>        library folder (default "/Media Library")
//   --deep               read each file's header over the network for a true
//                        capture date when the filename has none (slower, accurate)
//   --date-field <f>     earliest | modified | created  (default earliest)
//   --region us|eu|auto  pCloud data centre (default auto)
//   --limit <n>          only plan the first n files (for a quick look)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import {
  BUSINESSES,
  BUSINESS_BY_KEY,
  dateFromName,
  dateFromBuffer,
  human,
  kindOf,
  norm,
  validYM,
  ym,
} from "./lib/media-dates.mjs";

const HOSTS = { us: "api.pcloud.com", eu: "eapi.pcloud.com" };
// Point at a local mock during testing, e.g. PCLOUD_API_ORIGIN=http://127.0.0.1:8099
const ORIGIN_OVERRIDE = process.env.PCLOUD_API_ORIGIN ?? null;
const LIVE_PHOTO_MAX = 20 * 1024 * 1024;
const RESERVED = ["_Inbox", "_Duplicates", "_Reports"];
const HEADER_BYTES = 256 * 1024;
const CONCURRENCY = 4;

// ---------- args ----------

function parseArgs(argv) {
  const out = {
    source: null, dest: "/Media Library", apply: false, deep: false,
    dateField: "earliest", region: "auto", token: process.env.PCLOUD_TOKEN ?? null,
    login: false, undo: null, limit: Infinity,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--deep") out.deep = true;
    else if (a === "--login") out.login = true;
    else if (a === "--source") out.source = argv[++i];
    else if (a === "--dest") out.dest = argv[++i];
    else if (a === "--token") out.token = argv[++i];
    else if (a === "--undo") out.undo = argv[++i];
    else if (a === "--date-field") out.dateField = argv[++i];
    else if (a === "--region") out.region = argv[++i];
    else if (a === "--limit") out.limit = Number(argv[++i]);
    else if (a === "-h" || a === "--help") out.help = true;
    else fail(`Unknown argument: ${a}`);
  }
  if (!["earliest", "modified", "created"].includes(out.dateField)) fail(`--date-field must be earliest, modified or created`);
  if (!["auto", "us", "eu"].includes(out.region)) fail(`--region must be us, eu or auto`);
  return out;
}

function fail(msg) {
  console.error(`\n  ${msg}\n\n  node scripts/pcloud-sort.mjs --login\n  node scripts/pcloud-sort.mjs --source "/Automatic Upload" [--apply]\n`);
  process.exit(1);
}

const clean = (p) => "/" + p.split("/").filter(Boolean).join("/");

// ---------- pCloud API ----------

class PCloud {
  constructor(host, auth = null) {
    this.host = host;
    this.auth = auth;
    this.calls = 0;
  }

  async call(method, params = {}, { retries = 4 } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
    if (this.auth) q.set("auth", this.auth);
    const url = `${ORIGIN_OVERRIDE ?? `https://${this.host}`}/${method}?${q}`;

    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) await sleep(Math.min(500 * 2 ** attempt, 8000));
      try {
        this.calls++;
        const res = await fetch(url);
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`${method}: HTTP ${res.status}`);
          continue;
        }
        const json = await res.json();
        if (json.result === 0) return json;
        // 4000 = too many login tries, 5000 = internal error: both worth retrying
        if (json.result === 5000 || json.result === 4000) {
          lastErr = new Error(`${method}: ${json.error} (${json.result})`);
          continue;
        }
        const err = new Error(`${method}: ${json.error} (${json.result})`);
        err.result = json.result;
        throw err;
      } catch (e) {
        if (e.result) throw e; // a real API error, not worth retrying
        lastErr = e;
      }
    }
    throw lastErr;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (;;) {
        const k = i++;
        if (k >= items.length) return;
        out[k] = await fn(items[k], k);
      }
    })
  );
  return out;
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // swallow echo so the password is not shown or kept in scrollback
      rl._writeToOutput = (s) => {
        if (s.includes(question)) rl.output.write(question);
      };
    }
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim());
    });
  });
}

/** Log in and return { client, token }. Tries both data centres. */
async function login(region) {
  const email = await ask("  pCloud email: ");
  const password = await ask("  pCloud password (not shown, not stored): ", true);
  const regions = region === "auto" ? ["us", "eu"] : [region];

  for (const r of regions) {
    const api = new PCloud(HOSTS[r]);
    try {
      // digest auth: the password itself never goes over the wire
      const { digest } = await api.call("getdigest");
      const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
      const passworddigest = sha1(password + sha1(email.toLowerCase()) + digest);
      const info = await api.call("userinfo", { getauth: 1, username: email, digest, passworddigest, logout: 1 });
      api.auth = info.auth;
      return { client: api, token: info.auth, info, region: r };
    } catch (e) {
      if (regions.length > 1 && r === "us") continue; // wrong data centre, try Europe
      throw e;
    }
  }
}

async function connect(opts) {
  if (!opts.token) return login(opts.region);
  const regions = opts.region === "auto" ? ["us", "eu"] : [opts.region];
  let lastErr;
  for (const r of regions) {
    const api = new PCloud(HOSTS[r], opts.token);
    try {
      const info = await api.call("userinfo");
      return { client: api, token: opts.token, info, region: r };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ---------- listing ----------

/** Flatten a recursive listfolder into files, carrying each file's folder path. */
function flatten(meta, base, out = { files: [], folders: new Map() }) {
  out.folders.set(clean(base), meta.folderid);
  for (const e of meta.contents ?? []) {
    const p = `${base}/${e.name}`;
    if (e.isfolder) flatten(e, p, out);
    else out.files.push({
      fileid: e.fileid,
      name: e.name,
      size: e.size ?? 0,
      hash: e.hash !== undefined ? String(e.hash) : null,
      category: e.category,
      created: e.created,
      modified: e.modified,
      folderPath: clean(base),
      parentfolderid: e.parentfolderid ?? meta.folderid,
    });
  }
  return out;
}

async function listTree(api, folderPath) {
  try {
    const { metadata } = await api.call("listfolder", { path: clean(folderPath), recursive: 1, noshares: 1 });
    return flatten(metadata, clean(folderPath));
  } catch (e) {
    if (e.result === 2005) return null; // directory does not exist
    throw e;
  }
}

// ---------- dates ----------

const parseDate = (s) => {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

function metadataDate(file, field) {
  const c = parseDate(file.created);
  const m = parseDate(file.modified);
  let d;
  if (field === "created") d = c;
  else if (field === "modified") d = m;
  else d = c && m ? (c < m ? c : m) : c ?? m; // earliest: upload time is never before capture time
  if (!d) return null;
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  return validYM(y, mo) ? { y, m: mo } : null;
}

/** Read the first and last chunk of a file over HTTP to find a real capture date. */
async function deepDate(api, file, kind) {
  const link = await api.call("getfilelink", { fileid: file.fileid, skipfilename: 1 });
  const url = ORIGIN_OVERRIDE ? `${ORIGIN_OVERRIDE}${link.path}` : `https://${link.hosts[0]}${link.path}`;
  const get = async (range) => {
    const res = await fetch(url, { headers: { Range: range } });
    if (!res.ok && res.status !== 206) return null;
    return Buffer.from(await res.arrayBuffer());
  };
  const head = await get(`bytes=0-${HEADER_BYTES - 1}`);
  let d = head && dateFromBuffer(head, file.name, kind);
  if (!d && kind === "video" && file.size > HEADER_BYTES) {
    const tail = await get(`bytes=-${HEADER_BYTES}`); // iPhone .MOV keeps moov at the end
    d = tail && dateFromBuffer(tail, file.name, kind);
  }
  return d ?? null;
}

// ---------- planning ----------

function targetPath(dest, business, bucket, date, name) {
  const base = business ? `${dest}/Business/${business}` : `${dest}/Personal`;
  return `${base}/${bucket}/${date.y}/${ym(date)}/${name}`;
}

function uniqueName(dirPath, name, taken) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let i = 1; taken.has(`${dirPath}/${candidate}`.toLowerCase()); i++) candidate = `${stem}-${i}${ext}`;
  taken.add(`${dirPath}/${candidate}`.toLowerCase());
  return candidate;
}

// ---------- apply ----------

/** Create (or find) every folder on a path, caching ids. Root is folderid 0. */
async function ensureFolder(api, folderPath, cache) {
  const key = clean(folderPath);
  if (cache.has(key)) return cache.get(key);
  const parts = key.split("/").filter(Boolean);
  let id = 0;
  let sofar = "";
  for (const part of parts) {
    sofar += `/${part}`;
    if (cache.has(sofar)) {
      id = cache.get(sofar);
      continue;
    }
    const { metadata } = await api.call("createfolderifnotexists", { folderid: id, name: part });
    id = metadata.folderid;
    cache.set(sofar, id);
  }
  return id;
}

const csv = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;

function parseCsvLine(line) {
  const out = [];
  const re = /"((?:[^"]|"")*)"(?:,|$)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1].replace(/""/g, '"'));
  return out;
}

async function undo(api, manifestPath) {
  const lines = fs.readFileSync(manifestPath, "utf8").split("\n").slice(1).filter(Boolean);
  let restored = 0;
  const failed = [];
  for (const line of lines.reverse()) {
    const [fileid, , , fromFolderId, fromName] = parseCsvLine(line);
    try {
      const { metadata } = await api.call("renamefile", { fileid, tofolderid: fromFolderId, toname: fromName });
      if (metadata.deletedfileid) throw new Error(`move replaced an existing file (${metadata.deletedfileid})`);
      restored++;
    } catch (e) {
      failed.push(`${fromName}: ${e.message}`);
    }
  }
  console.log(`\n  Undo complete: ${restored} file(s) moved back${failed.length ? `, ${failed.length} failed` : ""}.`);
  for (const f of failed.slice(0, 20)) console.log(`    ${f}`);
  console.log();
}

// ---------- main ----------

async function run(opts) {
  const { client: api, token, info, region } = await connect(opts);
  console.log(`\n  Account: ${info.email}  (${region.toUpperCase()} data centre)`);
  console.log(`  Storage: ${human(info.usedquota)} of ${human(info.quota)} used`);
  if (!opts.token) {
    console.log(`\n  Your access token (reuse it to skip the login prompt):`);
    console.log(`    export PCLOUD_TOKEN='${token}'`);
  }
  if (opts.login) {
    console.log();
    return;
  }
  if (!opts.source) fail("Tell me which pCloud folder to sort, e.g. --source \"/Automatic Upload\"");

  const source = clean(opts.source);
  const dest = clean(opts.dest);
  if (source === dest || `${source}/`.startsWith(`${dest}/`) || `${dest}/`.startsWith(`${source}/`)) {
    fail("The source folder and the library folder must not contain each other.");
  }

  console.log(`\n  Source:  ${source}`);
  console.log(`  Library: ${dest}`);
  console.log(`  Mode:    ${opts.apply ? "APPLY (moving files in pCloud)" : "DRY RUN (nothing will be moved)"}\n`);

  process.stdout.write("  Listing pCloud…");
  const src = await listTree(api, source);
  if (!src) fail(`Source folder not found in pCloud: ${source}`);
  const lib = await listTree(api, dest);
  const inbox = lib ? [...lib.folders.keys()].filter((f) => f.startsWith(`${dest}/_Inbox/`)) : [];

  // Candidates: everything under source, plus anything parked in the library's _Inbox
  const candidates = [];
  for (const f of src.files) if (kindOf(f.name)) candidates.push({ ...f, root: source });
  if (lib) {
    for (const f of lib.files) {
      if (!kindOf(f.name)) continue;
      if (inbox.some((d) => f.folderPath === d || f.folderPath.startsWith(`${d}/`))) {
        candidates.push({ ...f, root: `${dest}/_Inbox` });
      }
    }
  }
  const alreadyFiled = lib
    ? lib.files.filter((f) => !inbox.some((d) => f.folderPath === d || f.folderPath.startsWith(`${d}/`)))
    : [];
  console.log(`\r  Found ${candidates.length} photo/video file(s) to sort; ${alreadyFiled.length} already in the library.`);
  if (candidates.length === 0) {
    console.log("  Nothing to do.\n");
    return;
  }

  // Business from a folder name anywhere under the scan root
  for (const f of candidates) {
    const rel = f.folderPath.startsWith(f.root) ? f.folderPath.slice(f.root.length) : "";
    f.business = rel.split("/").map((seg) => BUSINESS_BY_KEY.get(norm(seg))).find(Boolean) ?? null;
    f.kind = kindOf(f.name);
  }

  // Duplicates: pCloud's own content hash, free and exact. A copy already in the
  // library wins, then one filed under a business, then the oldest.
  const seen = new Map();
  for (const f of alreadyFiled) if (f.hash) seen.set(`${f.hash}:${f.size}`, `${f.folderPath}/${f.name}`);
  candidates.sort(
    (a, b) =>
      Number(!a.business) - Number(!b.business) ||
      (parseDate(a.created)?.getTime() ?? 0) - (parseDate(b.created)?.getTime() ?? 0) ||
      a.name.localeCompare(b.name)
  );
  for (const f of candidates) {
    if (!f.hash) continue;
    const key = `${f.hash}:${f.size}`;
    if (seen.has(key)) f.duplicateOf = seen.get(key);
    else seen.set(key, `${f.folderPath}/${f.name}`);
  }

  const planning = candidates.slice(0, opts.limit);

  // Dates
  const needDeep = [];
  for (const f of planning) {
    if (f.duplicateOf) continue;
    const byName = dateFromName(f.name);
    if (byName) f.date = { ...byName, source: "filename" };
    else if (opts.deep) needDeep.push(f);
    else {
      const d = metadataDate(f, opts.dateField);
      f.date = d ? { ...d, source: `pcloud-${opts.dateField}` } : null;
    }
  }
  if (needDeep.length) {
    let done = 0;
    await pool(needDeep, CONCURRENCY, async (f) => {
      let d = null;
      try {
        d = await deepDate(api, f, f.kind);
      } catch {
        // unreadable header: fall back to pCloud's timestamps below
      }
      f.date = d ? { ...d, source: "file-header" } : null;
      if (!f.date) {
        const md = metadataDate(f, opts.dateField);
        f.date = md ? { ...md, source: `pcloud-${opts.dateField}` } : null;
      }
      if (++done % 25 === 0) process.stdout.write(`\r  Reading file headers… ${done}/${needDeep.length}`);
    });
    process.stdout.write(`\r  Read ${needDeep.length} file header(s).            \n`);
  }
  for (const f of planning) {
    if (!f.duplicateOf && !f.date) f.date = { y: 1970, m: 1, source: "unknown" };
  }

  // Live Photo clips ride along with their photo
  const photoStems = new Set(
    planning.filter((f) => f.kind === "photo").map((f) => `${f.folderPath}/${f.name.replace(/\.[^.]+$/, "")}`.toLowerCase())
  );
  const photoDates = new Map();
  for (const f of planning) {
    if (f.kind === "photo" && f.date) photoDates.set(`${f.folderPath}/${f.name.replace(/\.[^.]+$/, "")}`.toLowerCase(), f.date);
  }

  // Destinations, collision-safe. renamefile REPLACES a file of the same name in
  // the destination, so every target name is reserved up front.
  const taken = new Set();
  for (const f of alreadyFiled) taken.add(`${f.folderPath}/${f.name}`.toLowerCase());
  const plan = [];
  for (const f of planning) {
    let dir;
    if (f.duplicateOf) {
      dir = `${dest}/_Duplicates`;
    } else {
      const stem = `${f.folderPath}/${f.name.replace(/\.[^.]+$/, "")}`.toLowerCase();
      const live = f.kind === "video" && f.size <= LIVE_PHOTO_MAX && photoStems.has(stem);
      if (live) {
        f.live = true;
        f.date = photoDates.get(stem) ?? f.date;
      }
      const bucket = f.kind === "photo" || live ? "Photos" : "Videos";
      dir = targetPath(dest, f.business, bucket, f.date, "").replace(/\/$/, "");
    }
    const toname = uniqueName(dir, f.name, taken);
    if (`${f.folderPath}/${f.name}` === `${dir}/${toname}`) continue; // already where it belongs
    plan.push({ ...f, toDir: dir, toName: toname });
  }

  // ---- summary ----
  const keep = plan.filter((p) => !p.duplicateOf);
  const dupes = plan.filter((p) => p.duplicateOf);
  const photos = keep.filter((p) => p.kind === "photo");
  const videos = keep.filter((p) => p.kind === "video" && !p.live);
  const sum = (a) => a.reduce((t, x) => t + x.size, 0);
  const lines = [];
  const say = (s = "") => lines.push(s);

  say(`  Photos:      ${String(photos.length).padStart(6)}   ${human(sum(photos))}`);
  say(`  Videos:      ${String(videos.length).padStart(6)}   ${human(sum(videos))}`);
  say(`  Duplicates:  ${String(dupes.length).padStart(6)}   ${human(sum(dupes))}  -> moved to _Duplicates, never deleted`);

  const years = new Map();
  for (const p of keep) {
    const y = years.get(p.date.y) ?? { n: 0, bytes: 0 };
    y.n++; y.bytes += p.size;
    years.set(p.date.y, y);
  }
  say("\n  By year:");
  for (const [y, v] of [...years].sort((a, b) => b[0] - a[0])) {
    say(`    ${y === 1970 ? "unknown" : y}   ${String(v.n).padStart(6)} files   ${human(v.bytes)}`);
  }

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
  if (!opts.deep && (sources.get(`pcloud-${opts.dateField}`) ?? 0) > keep.length / 4) {
    say("    Many dates came from pCloud's own timestamps, which can be upload time");
    say("    rather than capture time. Re-run with --deep to read the real dates.");
  }

  const big = [...videos].sort((a, b) => b.size - a.size).slice(0, 15);
  if (big.length) {
    say("\n  Largest videos (the usual storage hogs):");
    for (const v of big) say(`    ${human(v.size).padStart(9)}   ${v.folderPath}/${v.name}`);
  }
  console.log("\n" + lines.join("\n") + "\n");

  if (!opts.apply) {
    console.log("  Sample of planned moves:");
    for (const p of plan.slice(0, 10)) console.log(`    ${p.name}  ->  ${p.toDir.slice(dest.length + 1)}/${p.toName}`);
    console.log(`\n  Dry run only. Re-run with --apply to move ${plan.length} file(s) inside pCloud.\n`);
    return;
  }

  // ---- apply ----
  const reportDir = "media-reports";
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const manifestPath = path.join(reportDir, `pcloud-moves-${stamp}.csv`);
  const manifest = fs.createWriteStream(manifestPath);
  manifest.write("fileid,to_folder,to_name,from_folderid,from_name,from_folder\n");

  const folderCache = new Map();
  if (lib) for (const [p, id] of lib.folders) folderCache.set(p, id);
  if (src) for (const [p, id] of src.folders) folderCache.set(p, id);

  // Create every destination folder first, so the moves below can run in
  // parallel without racing each other to create the same folder.
  const dirs = [...new Set(plan.map((p) => p.toDir))].sort();
  for (const d of dirs) await ensureFolder(api, d, folderCache);
  process.stdout.write(`  Prepared ${dirs.length} destination folder(s).\n`);

  let moved = 0;
  const failed = [];
  let aborted = null;
  await pool(plan, CONCURRENCY, async (p) => {
    if (aborted) return;
    try {
      const tofolderid = folderCache.get(clean(p.toDir));
      const { metadata } = await api.call("renamefile", { fileid: p.fileid, tofolderid, toname: p.toName });
      if (metadata.deletedfileid) {
        // Should be impossible: every target name was reserved up front. Stop now.
        aborted = `Moving ${p.name} replaced an existing file (fileid ${metadata.deletedfileid}). Stopped to avoid further loss.`;
        return;
      }
      manifest.write(
        [p.fileid, p.toDir, p.toName, p.parentfolderid, p.name, p.folderPath].map(csv).join(",") + "\n"
      );
      moved++;
      if (moved % 25 === 0) process.stdout.write(`\r  Moved ${moved}/${plan.length}`);
    } catch (e) {
      failed.push(`${p.folderPath}/${p.name}: ${e.message}`);
    }
  });
  await new Promise((r) => manifest.end(r));

  console.log(`\r  Moved ${moved}/${plan.length} file(s).            `);
  if (aborted) console.log(`\n  ABORTED: ${aborted}`);
  if (failed.length) {
    console.log(`\n  ${failed.length} file(s) could not be moved and were left where they were:`);
    for (const f of failed.slice(0, 20)) console.log(`    ${f}`);
  }
  console.log(`\n  Undo this run any time with:\n    node scripts/pcloud-sort.mjs --undo "${manifestPath}"\n`);
  if (aborted || failed.length) process.exitCode = 1;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) fail("pCloud media sorter");
else if (opts.undo) {
  const { client } = await connect(opts);
  await undo(client, opts.undo);
} else {
  await run(opts);
}
