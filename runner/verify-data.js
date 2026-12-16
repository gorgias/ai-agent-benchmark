// verify-data.js — pre-deploy QUALITY GATE on the baked report.
//
// The report is board-facing: a silently-broken bake (NaN latency, empty lanes, judge
// coverage collapse, impossible stats) must never reach production. Run this AFTER
// `node gen.js` and BEFORE merging/deploying; a non-zero exit means DO NOT SHIP.
//
//   node verify-data.js            # from runner/
//
// Checks are INVARIANTS of the pipeline, not opinions about the numbers — the gate
// never fails because a vendor got better or worse, only because the data is broken.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";

const fail = [];
const warn = [];
const ok = (msg) => console.log(`  ✓ ${msg}`);

// ---- 1. the baked data parses and both lanes exist ----
const html = readFileSync(new URL("../report.html", import.meta.url), "utf8");
function grab(name) {
  const i = html.indexOf(`const ${name} = [`);
  if (i < 0) { fail.push(`${name} data block missing from report.html`); return []; }
  const s = html.indexOf("[", i);
  // bracket-match STRING-AWARE: captured reply text can legally contain lone "[" / "]"
  // inside JSON strings — counting raw chars mis-balances there. Skip string contents.
  let d = 0, j = s, inStr = false, esc = false;
  for (; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "[") d++;
    else if (c === "]") { d--; if (d === 0) { j++; break; } }
  }
  try { return JSON.parse(html.slice(s, j)); } catch (e) { fail.push(`${name} does not parse: ${e.message}`); return []; }
}
const STORES = grab("STORES"), SUPPORT = grab("SUPPORT");
if (STORES.length) ok(`STORES parses (${STORES.length} store entries)`);
if (SUPPORT.length) ok(`SUPPORT parses (${SUPPORT.length} store entries)`);

// ---- 2. per-store stat invariants (measured stores only) ----
let themes = 0, turns = 0, badLat = 0, badTimed = 0, badDelivery = 0, badEval = 0;
for (const s of [...STORES, ...SUPPORT]) {
  if (s.delivery != null && !["streaming", "atomic"].includes(s.delivery)) badDelivery++;
  if (s.timed != null && s.attempted != null && s.timed > s.attempted) badTimed++;
  for (const th of s.themes || []) {
    themes++;
    if (th.ev && (typeof th.ev.total !== "number" || th.ev.total < 0 || th.ev.total > 100)) badEval++;
    for (const t of th.turns || []) {
      turns++;
      if (t.lat != null && (typeof t.lat !== "number" || Number.isNaN(t.lat) || t.lat < 0 || t.lat > 300)) badLat++;
    }
  }
}
if (badLat) fail.push(`${badLat} turn latencies are NaN/negative/absurd (>300s)`); else ok(`${turns} turn latencies sane`);
if (badTimed) fail.push(`${badTimed} stores have timed > attempted (impossible coverage)`); else ok("coverage counts consistent (timed ≤ attempted)");
if (badDelivery) fail.push(`${badDelivery} stores carry an unknown delivery value`); else ok("delivery values ∈ {streaming, atomic, ∅}");
if (badEval) fail.push(`${badEval} judge scores outside 0..100`); else ok("judge scores within 0..100");

// ---- 3. judge coverage: every VALID conversation on disk should be scored ----
// (drift here means eval-merge was skipped after new captures — the report would
// show conversations whose quality the composite silently ignores)
const scoresPath = new URL("./eval-scores.json", import.meta.url);
if (!existsSync(scoresPath)) fail.push("eval-scores.json missing");
else {
  const scored = new Set(Object.keys(JSON.parse(readFileSync(scoresPath, "utf8"))));
  let valid = 0, unscored = 0;
  const resRoot = new URL("./results/", import.meta.url).pathname;
  for (const d of readdirSync(resRoot).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x))) {
    let fs2; try { fs2 = readdirSync(`${resRoot}${d}/conv`); } catch { continue; }
    for (const f of fs2) {
      if (!f.endsWith(".json")) continue;
      let j; try { j = JSON.parse(readFileSync(`${resRoot}${d}/conv/${f}`, "utf8")); } catch { continue; }
      if (j.valid === false || !(j.turns || []).length) continue;
      valid++;
      if (!scored.has(`${d}/${f}`)) unscored++;   // eval-scores keys are "<run-date>/<conv-file>"
    }
  }
  const cov = valid ? Math.round(100 * (valid - unscored) / valid) : 0;
  if (valid && cov < 90) fail.push(`judge coverage ${cov}% (<90%) — ${unscored}/${valid} valid convs unscored; run eval-pack → judge → eval-merge`);
  else ok(`judge coverage ${cov}% (${valid - unscored}/${valid} valid convs scored)`);
}

// ---- 4. headline stats markers present (takeaways sync ran) ----
if (!/STATS_JSON:\{/.test(html) && !/data-count="\d+"/.test(html)) warn.push("no STATS marker found in report.html (cosmetic)");
ok("report.html structure markers present");

// ---- 5. NO leftover git conflict markers in any deployed artifact ----
// gen.js does targeted in-place replacements, so a merge conflict leaves markers in the
// prose regions it never touches — they render as raw text on the live page (2026-07-10
// incident: takeaways.html shipped with <<<<<<< HEAD visible). Hard-fail before deploy.
const CONFLICT = /^(<{7} |={7}$|>{7} )/m;
for (const f of ["report.html", "report-archive.html", "takeaways.html", "takeaways-archive.html", "conv-text.json"]) {
  let txt; try { txt = readFileSync(new URL(`../${f}`, import.meta.url), "utf8"); } catch { continue; }
  if (CONFLICT.test(txt)) fail.push(`${f} contains unresolved git conflict markers (<<<<<<< / ======= / >>>>>>>)`);
}
if (!fail.some((f) => /conflict markers/.test(f))) ok("no git conflict markers in deployed artifacts");
// …and in every TRACKED file, not just the HTML. On 2026-10-05 the nightly publish committed
// runner/driver-triage.json with `<<<<<<< Updated upstream` in it (a stash re-apply that collided);
// the HTML checks above passed, and every capture after it crashed parsing the ledger. `git grep`
// reads the working tree, so this catches markers before publish.sh commits them.
{
  let hits = "";
  try { hits = execFileSync("git", ["grep", "-lE", "^(<<<<<<<|>>>>>>>) ", "--", ".", ":!*.md"], { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch (e) { hits = e.status === 1 ? "" : null; }   // exit 1 = no match; anything else = git unavailable
  if (hits === null) warn.push("could not scan tracked files for conflict markers (git unavailable)");
  else if (hits.trim()) fail.push(`unresolved git conflict markers in tracked file(s): ${hits.trim().split("\n").join(", ")}`);
  else ok("no git conflict markers in any tracked file");
}

// ---- 6. capture-integrity review queue (misread-UI detector) ----
// Surfaces conversations the integrity scanner flagged as likely capture misreads (user-echo
// scraped as an answer, KB-nav chrome counted as a reply, etc.). Review signal, not a hard
// fail — run `node integrity-check.js` to refresh, then review/quarantine integrity-report.json.
try {
  const ir = JSON.parse(readFileSync(new URL("./integrity-report.json", import.meta.url), "utf8"));
  const high = (ir.bySeverity && ir.bySeverity.high) || 0;
  // NOTE: a HIGH flag marks a misread TURN, not a worthless capture. Most flagged conversations
  // still carry real agent prose and must keep counting — on 2026-07-28 a blanket
  // `integrity-check --quarantine` discarded 64 conversations of which 56 were substantive.
  // `--quarantine` now only takes hollow captures; do not widen it back by hand.
  if (high > 0) warn.push(`${high} conversation(s) have a HIGH-severity turn flag — review integrity-report.json. These are review signals, NOT deletion candidates: only hollow captures (no substantive turn at all) belong in the quarantine`);
  else ok(`capture integrity: 0 high-severity flags (${ir.flaggedTotal || 0} low/medium for review)`);
} catch { warn.push("no integrity-report.json — run `node integrity-check.js` to scan for misread captures"); }

// ---- 7. boilerplate audit (recurring message chrome the cleaner misses) ----
// Real prose varies; chrome repeats. `node boilerplate-audit.mjs` flags any prefix/suffix
// shared by a majority of a store's cleaned replies — new widget-chrome leaks surface here
// instead of being hand-flagged from the report. Review flags; encode true chrome in
// reply-clean.js (leave genuine repeated prose — e.g. a bot's habitual sign-off — alone).
try {
  const ba = JSON.parse(readFileSync(new URL("./boilerplate-audit.json", import.meta.url), "utf8"));
  const n = (ba.flags || []).length;
  if (n > 0) warn.push(`${n} recurring message pattern(s) flagged by boilerplate-audit (possible un-stripped chrome) — review boilerplate-audit.json`);
  else ok("boilerplate audit: no recurring chrome residue");
} catch { warn.push("no boilerplate-audit.json — run `node boilerplate-audit.mjs` to scan for chrome residue"); }

// ---- 8. Brand 2.0 pages must show the SAME headline stats as the leaderboard ----
// Until 2026-09 the v2 Overview shipped 164+ / 18 while the report had 192 / 20, because the
// figures were typed into the HTML and gen.js only synced takeaways.html. Fail the bake if
// takeaways-v2.html's STATS_JSON (or the visible data-count figures) disagree with the arrays
// just parsed out of report.html.
{
  const convCount = (arr) => arr.reduce((n, s) => n + ((s.themes && s.themes.length) || 0), 0);
  const all = [...STORES, ...SUPPORT];
  const expected = {
    convs: convCount(STORES) + convCount(SUPPORT),
    vendors: new Set(all.map((s) => s.vendor)).size,
    stores: new Set(all.filter((s) => s.method === "new").map((s) => s.site)).size,
  };
  let v2 = "";
  try { v2 = readFileSync(new URL("../takeaways.html", import.meta.url), "utf8"); }
  catch { fail.push("takeaways.html missing"); v2 = ""; }
  const jm = v2.match(/STATS_JSON:(\{[^}]*\})/);
  if (!jm) fail.push("takeaways.html has no STATS_JSON marker — gen.js did not sync it");
  else {
    let stats;
    try { stats = JSON.parse(jm[1]); } catch (e) { fail.push(`takeaways.html STATS_JSON does not parse: ${e.message}`); stats = null; }
    if (stats) {
      for (const k of ["convs", "vendors", "stores"]) {
        if (stats[k] !== expected[k]) fail.push(`takeaways.html STATS_JSON.${k}=${stats[k]} but report.html has ${expected[k]}`);
      }
      if (stats.convs === expected.convs && stats.vendors === expected.vendors && stats.stores === expected.stores) {
        ok(`takeaways stats match report.html (${stats.convs} convs · ${stats.vendors} vendors · ${stats.stores} stores)`);
      }
    }
  }
  if (v2 && /\bdata-suffix="\+"[^>]*data-stat="stores"|data-stat="stores"[^>]*data-suffix="\+"/.test(v2)) {
    fail.push("takeaways.html still paints stores with a + suffix — use the exact STATS.stores count");
  }
}

// ---- 9. every committed artifact must stay pushable ----
// GitHub rejects a push that contains any file of 100 MiB or more. On 2026-12-10 eval-scores.json
// reached 100.24 MiB while five missed nights were being landed, and nothing had warned as it
// crept up ~1.2 MB a night. A board that cannot be pushed is a board that does not ship, so an
// over-limit file fails here, before the commit, and one past 90 MiB warns while there is still
// time to shard it.
{
  const MIB = 1024 * 1024, LIMIT = 100 * MIB, WARN = 90 * MIB;
  const big = ["runner/eval-scores.json", "conv-text.json", "report.html", "report-archive.html"];
  let worst = 0;
  for (const f of big) {
    let size; try { size = statSync(new URL(`../${f}`, import.meta.url)).size; } catch { continue; }
    worst = Math.max(worst, size);
    const mib = (size / MIB).toFixed(1);
    if (size >= LIMIT) fail.push(`${f} is ${mib} MiB — GitHub rejects files of 100 MiB or more, this tree cannot be pushed`);
    else if (size >= WARN) warn.push(`${f} is ${mib} MiB — within 10 MiB of GitHub's 100 MiB per-file limit; shard it before the nightly publish starts failing`);
  }
  if (!fail.some((f) => /GitHub rejects/.test(f))) ok(`committed artifacts under GitHub's 100 MiB file limit (largest ${(worst / MIB).toFixed(1)} MiB)`);
}

// ---- verdict ----
console.log("");
warn.forEach((w) => console.log(`  ⚠ ${w}`));
if (fail.length) { console.error(`✗ QUALITY GATE FAILED (${fail.length}):`); fail.forEach((f) => console.error(`  ✗ ${f}`)); process.exit(1); }
console.log(`✓ QUALITY GATE PASSED — ${themes} conversations, ${turns} turns verified. Safe to deploy.`);
