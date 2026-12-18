// Tests for runner/ledger-merge.js and the way server/git-sync.sh uses it (PLTIRS-13958).
// Run:  node --test
//
// 2026-12-14 and 2026-12-16: a board PR merged during the day changed runner/driver-triage.json,
// which the capture checkpoints also commit. The rebase at PUBLISH START stopped on it, sync_master
// aborted, and the night's pull request conflicted with master (#425, #428). These tests rebuild
// that in throwaway repositories and check the rebase now completes with both sides' entries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeMaps, mergeLedger, LEDGERS } from "./ledger-merge.js";
import { serializeScores } from "./scores-io.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "..", "server", "git-sync.sh");
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };
const git = (cwd, ...a) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=master", ...a], { cwd, env: ENV, stdio: ["ignore", "pipe", "pipe"] }).toString();
const triage = (stores) => JSON.stringify({ stores }, null, 1);
const TRIAGE = "runner/driver-triage.json", SCORES = "runner/eval-scores.json";

// ── pure merge ───────────────────────────────────────────────────────────────
test("mergeMaps: each side's own changes are kept, both-changed goes to the newer stamp", () => {
  const base = { a: { at: "1" }, b: { at: "1" }, c: { at: "1" }, d: { at: "1" } };
  const master = { a: { at: "2" }, b: { at: "1" }, c: { at: "5" }, d: { at: "1" }, m: { at: "1" } };
  const local = { a: { at: "1" }, b: { at: "3" }, c: { at: "4" }, l: { at: "1" } };   // local deleted d
  assert.deepEqual(mergeMaps(base, master, local, "at"),
    { a: { at: "2" }, b: { at: "3" }, c: { at: "5" }, m: { at: "1" }, l: { at: "1" } });
});

test("mergeMaps: a tie, or no stamp, goes to the machine's side", () => {
  assert.deepEqual(mergeMaps({}, { k: { x: 1 } }, { k: { x: 2 } }, "at"), { k: { x: 2 } });
});

test("mergeLedger: the triage ledger merges inside `stores`", () => {
  const spec = LEDGERS[TRIAGE];
  const out = mergeLedger(spec, { stores: {} }, { stores: { m: { at: "1" } } }, { stores: { l: { at: "1" } } });
  assert.deepEqual(out, { stores: { m: { at: "1" }, l: { at: "1" } } });
});

// ── through git ──────────────────────────────────────────────────────────────
// origin + seed (stands in for whoever merges to master) + box (the capture machine). The merge
// script and the scores serializer are TRACKED in the seed, as they are on the machine: an
// untracked copy would be stashed away by the very sync that needs it.
function repos(files) {
  const root = mkdtempSync(path.join(tmpdir(), "ledgermerge-"));
  const origin = path.join(root, "origin.git"), seed = path.join(root, "seed"), box = path.join(root, "box");
  git(root, "init", "-q", "--bare", origin);
  git(root, "clone", "-q", origin, seed);
  mkdirSync(path.join(seed, "runner"), { recursive: true });
  for (const f of ["ledger-merge.js", "scores-io.js", "package.json"]) copyFileSync(path.join(HERE, f), path.join(seed, "runner", f));
  for (const [f, txt] of Object.entries(files)) writeFileSync(path.join(seed, f), txt);
  git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "seed"); git(seed, "push", "-q", "origin", "HEAD:master");
  git(root, "clone", "-q", origin, box);
  return { root, seed, box };
}
const write = (dir, f, txt) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), txt); };
const upstream = (seed, f, txt) => { write(seed, f, txt); git(seed, "commit", "-q", "-am", "upstream"); git(seed, "push", "-q", "origin", "HEAD:master"); };
// `say` first: macOS ships /usr/bin/say (text to speech), which git-sync.sh would otherwise keep.
const sync = (box) => execFileSync("bash", ["-c", `say() { echo "$*"; }; . "${LIB}"; sync_master`], { cwd: box, env: ENV, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (dir, f) => readFileSync(path.join(dir, f), "utf8");
const onMaster = (box) => git(box, "merge-base", "--is-ancestor", "origin/master", "HEAD") === "";

test("sync_master: a checkpoint commit that conflicts on the triage ledger is rebased, not abandoned", () => {
  const { root, seed, box } = repos({ [TRIAGE]: triage({ a: { at: "2026-12-16T01:00:00Z" } }) });
  try {
    // a board PR merged during the day moves store `a` and adds `m`…
    upstream(seed, TRIAGE, triage({ a: { at: "2026-12-16T09:00:00Z" }, m: { at: "2026-12-16T09:00:00Z" } }));
    // …while the machine's checkpoint committed a newer `a`, a new `l`, and a capture
    write(box, TRIAGE, triage({ a: { at: "2026-12-16T15:00:00Z" }, l: { at: "2026-12-16T15:00:00Z" } }));
    write(box, "runner/results/2026-12-16/conv/x.json", "{}\n");
    git(box, "add", "-A"); git(box, "commit", "-q", "-m", "Server capture 2026-12-16: raw unjudged convs");
    const log = sync(box);
    assert.ok(onMaster(box), `still behind master:\n${log}`);
    assert.doesNotMatch(log, /WARN sync_master/);
    const j = JSON.parse(read(box, TRIAGE));
    assert.deepEqual(Object.keys(j.stores).sort(), ["a", "l", "m"]);
    assert.equal(j.stores.a.at, "2026-12-16T15:00:00Z");                 // the newer write
    assert.equal(read(box, TRIAGE), triage(j.stores));                     // the writer's own format
    assert.ok(existsSync(path.join(box, "runner/results/2026-12-16/conv/x.json")), "capture kept");
    assert.equal(git(box, "status", "--porcelain"), "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("sync_master: a conflict on anything that is not a ledger still aborts, as before", () => {
  const { root, seed, box } = repos({ "runner/vendors.js": "export const STORES = [];\n" });
  try {
    upstream(seed, "runner/vendors.js", "export const STORES = ['master'];\n");
    write(box, "runner/vendors.js", "export const STORES = ['box'];\n");
    git(box, "commit", "-q", "-am", "sourcing");
    const before = git(box, "rev-parse", "HEAD");
    const log = sync(box);
    assert.match(log, /WARN sync_master: pull failed/);
    assert.equal(git(box, "rev-parse", "HEAD"), before);
    assert.equal(read(box, "runner/vendors.js"), "export const STORES = ['box'];\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("sync_master: a pull that fails before rebasing (no network) is reported, not taken for success", () => {
  const { root, box } = repos({ [TRIAGE]: triage({}) });
  try {
    git(box, "remote", "set-url", "origin", path.join(root, "gone.git"));
    assert.match(sync(box), /WARN sync_master: pull failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("sync_master: uncommitted scores keep master's new conversations after the stash restore", () => {
  const scores = (o) => serializeScores(o);
  const e = (judged_at) => ({ v: 2, total: 50, judged_at });
  const { root, seed, box } = repos({ [SCORES]: scores({ "d/a.json": e("1") }) });
  try {
    upstream(seed, SCORES, scores({ "d/a.json": e("1"), "d/m.json": e("2") }));   // a night merged by hand
    write(box, SCORES, scores({ "d/a.json": e("1"), "d/l.json": e("3") }));        // tonight's judging, not committed
    const log = sync(box);
    assert.ok(onMaster(box), log);
    const j = JSON.parse(read(box, SCORES));
    assert.deepEqual(Object.keys(j).sort(), ["d/a.json", "d/l.json", "d/m.json"]);
    assert.equal(read(box, SCORES), scores(j));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
