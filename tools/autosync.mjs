/* PPOP HUB daily autopilot.
 *
 * What it does: opens the site's own index.html in a headless browser, loads ppop-catalog.json into it as if you had
 * imported it, runs the site's own sync and refresh code for every channel, and writes the result back to ppop-catalog.json.
 * Because the site's own code does the work, there is no second copy of the sync logic to keep in step.
 *
 * Needs: the YT_API_KEY environment variable (a YouTube Data API key; keep it in a GitHub secret, never in this file).
 * Run by .github/workflows/autosync.yml once a day, or by hand:  YT_API_KEY=... node tools/autosync.mjs
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

// ---- settings (change here, not in the logic) ----
const CATALOG_PATH = process.env.CATALOG_PATH || "ppop-catalog.json"; // where the published catalog lives, relative to the repo root
const FULL_REFRESH_EVERY_DAYS = 14;  // videos' view counts are refreshed every run; playlists and channel details every this many days (YouTube's limit is 30)
const MIN_KEEP = 0.5;                // refuse to save if the new catalog has fewer than this share of the old catalog's videos
const RUN_LIMIT_MS = 25 * 60 * 1000;
// --------------------------------------------------

const fail = msg => { console.error(`\nAUTOSYNC STOPPED: ${msg}`); process.exit(1); };
const KEY = (process.env.YT_API_KEY || "").trim();
if (!KEY) fail("YT_API_KEY is not set. Add your YouTube API key as a repository secret named YT_API_KEY.");
const catalogFile = path.resolve(CATALOG_PATH);
if (!fs.existsSync(catalogFile)) fail(`${CATALOG_PATH} was not found. Publish the catalog once from the site first, then this job can keep it fresh.`);
const raw = fs.readFileSync(catalogFile, "utf8");
let before; try { before = JSON.parse(raw); } catch { fail(`${CATALOG_PATH} is not valid JSON, so it was left untouched.`); }

let chromium;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { fail("The 'playwright' package is not installed (the workflow installs it)."); }

// A tiny local web server so the site runs from a normal http address, like it does for visitors.
const root = process.cwd(), types = { ".html": "text/html", ".json": "application/json", ".js": "text/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+$/, "/index.html"));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" }).end(fs.readFileSync(file));
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const timer = setTimeout(() => fail("The run took too long and was stopped. The catalog was left untouched."), RUN_LIMIT_MS);
try {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", e => console.error("page error:", e.message));
  page.on("dialog", d => d.dismiss());
  await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort()); // fonts are not needed here
  await page.goto(base + "index.html");
  await page.waitForFunction(() => typeof S !== "undefined" && typeof loading !== "undefined" && !loading, null, { timeout: 60000 });

  const out = await page.evaluate(async ({ raw, key, fullEvery, minKeep }) => {
    const clean = cleanSnapshot(JSON.parse(raw));
    if (!clean) return { error: "ppop-catalog.json is not a valid PPOP HUB catalog, so it was left untouched." };
    applySnapshot(clean, true);            // the file becomes the working catalog, as if imported
    S.settings.apiKey = key;               // lives only in this temporary browser
    const countVideos = () => channels().reduce((n, c) => n + Object.keys(S.catalog[c.id]?.videos || {}).length, 0);
    const startVideos = countVideos(), results = [];
    for (const src of channels()) {
      const cat = S.catalog[src.id];
      if (!cat?.channelId) { results.push([src.name, "skipped: not synced yet. Do its first sync on the site, then publish."]); continue; }
      const sync = await syncSource(src);  // new uploads and premieres (screened by name on company channels)
      if (STOP_EVERYTHING.includes(sync)) { results.push([src.name, `stopped: ${sync}`]); break; }
      const full = Date.now() - (S.catalog[src.id].refreshedAt || 0) > fullEvery * 864e5;
      const refresh = full ? await refreshSource(src) : await refreshStats(src); // view counts every run; playlists now and then
      results.push([src.name, `sync ${sync}, ${full ? "full refresh" : "views refresh"} ${refresh}`]);
      if (STOP_EVERYTHING.includes(refresh)) break;
    }
    const endVideos = countVideos(), snap = buildSnapshot(), text = JSON.stringify(snap);
    const problems = [];
    if (text.includes(key)) problems.push("the API key appeared in the catalog text");
    if (!cleanSnapshot(snap)) problems.push("the new catalog failed the site's own validity check");
    if (startVideos > 0 && (endVideos === 0 || (startVideos - endVideos >= 3 && endVideos < startVideos * minKeep))) problems.push(`the video count fell from ${startVideos} to ${endVideos}`);
    if (!results.some(([, r]) => /ok/.test(r) && !/error|stopped/.test(r))) problems.push("no channel finished successfully");
    return { results, startVideos, endVideos, quota: quotaUsed, log: S.syncLog.slice(-60), problems, text };
  }, { raw, key: KEY, fullEvery: FULL_REFRESH_EVERY_DAYS, minKeep: MIN_KEEP });

  if (out.error) fail(out.error);
  console.log(out.log.join("\n"));
  console.log("\nResults:"); for (const [name, r] of out.results) console.log(`  ${name}: ${r}`);
  console.log(`Videos: ${out.startVideos} -> ${out.endVideos}. About ${out.quota} YouTube quota units used.`);
  if (out.problems.length) fail(`not saved, because ${out.problems.join("; ")}. The catalog was left untouched.`);
  fs.writeFileSync(catalogFile, out.text);
  console.log(`Saved ${CATALOG_PATH}.`);
} finally { clearTimeout(timer); await browser.close(); server.close(); }
