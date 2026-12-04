# Photos & videos: free the phone, organize pCloud

Your setup: **pCloud app on the iPhone**, **pCloud in a browser** on the computer, no pCloud desktop app.

Three pieces:

1. **pCloud Automatic Upload** (iPhone app) gets everything off the phone.
2. **`scripts/pcloud-sort.mjs`** reorganizes the photos *inside your pCloud account* over pCloud's API — nothing is downloaded, nothing syncs, you don't need the desktop app.
3. **Venture HQ → Media** indexes the albums and clips worth finding again.

---

## 1. Free up the iPhone

Menu names shift between pCloud app versions; the shape of it is stable.

1. **Check iCloud Photos first.** Settings → your name → iCloud → Photos.
   - If it is **on**, deleting a photo on the phone also deletes it from iCloud and your other Apple devices. Fine once pCloud has a copy — just know it before you delete.
   - If "Optimize iPhone Storage" is on, the full-size originals live in iCloud and pCloud must pull each one down before uploading. Expect it to be slow.
2. **Turn on Automatic Upload** in the pCloud iPhone app (Settings → Automatic Upload). Enable **both photos and videos**, and grant **All Photos** access when iOS asks — not "Selected Photos".
3. **Let it finish.** iOS suspends background uploads, so: plug in, stay on Wi-Fi, leave the pCloud app open and on screen. A large video library can take a night or two.
4. **Verify before deleting anything.** Compare the count in Photos (Library → All Photos, scroll to the bottom) against the `Automatic Upload` folder in pCloud, and open a few of the oldest and newest videos in pCloud to confirm they really play.
5. **Then delete from the phone.** Use pCloud's "Free up space" if your version has it (it only removes what is already uploaded). Otherwise delete in Photos, biggest videos first: Albums → Media Types → Videos.
6. **Empty Recently Deleted** (Photos → Albums → Recently Deleted → Delete All). Until you do, iOS keeps the files 30 days and you get none of the space back.

Leave Automatic Upload on afterwards and repeat steps 4–6 monthly.

---

## 2. Sort the pCloud library

Runs on your computer and talks to pCloud over the internet. **Your photos never leave pCloud** — the script only tells pCloud where to move things, so it is fast regardless of library size and uses no bandwidth or disk.

You need Node 18+ on the computer (`node --version` to check; if missing, install from nodejs.org). Then, from this project folder:

```bash
# 1. log in once and get a token (password is sent as a digest, never stored)
npm run pcloud:sort -- --login

# 2. paste the token it prints, then preview — this moves nothing
export PCLOUD_TOKEN='...the token...'
npm run pcloud:sort -- --source "/Automatic Upload" --deep

# 3. when the preview looks right
npm run pcloud:sort -- --source "/Automatic Upload" --deep --apply
```

On Windows PowerShell, use `$env:PCLOUD_TOKEN='...'` instead of `export`.

Resulting layout inside pCloud:

```
Media Library/
  _Inbox/<Business>/                    drop a shoot here; next run files it under that business
  Personal/Photos/2026/2026-07/
  Personal/Videos/2026/2026-07/
  Business/Penthouse Yoga/Photos/2026/2026-07/
  Business/Penthouse Yoga/Videos/2026/2026-07/
  _Duplicates/                          exact copies, parked for you to review
```

### How it decides

- **Date** — in order: a date in the filename; then, with `--deep`, the real capture date read out of the file's own header (EXIF for JPEG/HEIC, the `mvhd` atom for MOV/MP4 — it fetches only the first and last 256 KB of each file); then pCloud's own timestamps. **Use `--deep`.** Without it, iPhone files named `IMG_1234.JPG` fall back to pCloud timestamps, which are often the *upload* date, so everything piles into the month you ran the backup. The summary always tells you how many dates came from each source.
- **Photos vs videos** — by file type. A Live Photo's short `.mov` is kept beside its photo rather than dumped in Videos.
- **Business** — the script cannot tell what is in a picture. A file is filed under a business only if it sits in a folder named after one (the `_Inbox/<Business>` folders, or any folder named e.g. `penthouse-yoga`). Everything else goes to Personal, sorted by date.
- **Duplicates** — pCloud gives every file a content hash, so exact copies are spotted without downloading anything. A copy already in the library wins, then one filed under a business, then the oldest. The rest move to `_Duplicates`.

### Safety

- **Dry run is the default.** Nothing moves without `--apply`.
- **Nothing is ever deleted** — not even duplicates.
- **No file is ever overwritten.** pCloud's move API silently replaces a file if one of the same name is already at the destination, so the script reserves every destination name in advance and adds `-1`, `-2` where needed. If pCloud ever reports a replacement anyway, the run stops immediately rather than continuing.
- **Every run is undoable.** Each run writes `media-reports/pcloud-moves-<timestamp>.csv`; reverse it with:
  ```bash
  npm run pcloud:sort -- --undo "media-reports/pcloud-moves-....csv"
  ```
- **Re-running is safe.** Files already filed are left alone; only new uploads get moved.

### Other flags

| Flag | What it does |
|---|---|
| `--dest "<path>"` | library folder (default `/Media Library`) |
| `--limit <n>` | only plan the first n files — good for a first look |
| `--date-field earliest\|modified\|created` | which pCloud timestamp to trust when there is no better source (default `earliest`) |
| `--region us\|eu\|auto` | pCloud data centre (default `auto`, tries both) |

The summary also lists the 15 largest videos, which is the fastest way to see what is actually eating your space.

---

## 3. If you ever install the pCloud desktop app

`scripts/media-sort.mjs` (`npm run media:sort`) does the same job against a normal folder on disk — pCloud Drive, an external drive, anything. Same layout, same safety rules, same `--undo`. See `--help`.

---

## 4. Index what matters in Venture HQ

Open **Media** in the top nav, or the Media section on any business page, and add the albums and clips worth finding again: title, type, a pCloud share link, date shot, tags. Leave the business as "Personal" for non-business media. Everything added is searchable from Cmd+K and filterable by type, business and tag.

Like the Documents index, this stores links only — the files stay in pCloud.
