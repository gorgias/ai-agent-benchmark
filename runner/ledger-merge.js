// ledger-merge.js: resolve a git conflict on one of the machine's JSON ledgers, key by key.
//
//   node runner/ledger-merge.js <path>      (from the repository root, while <path> is unmerged)
//
// WHY (2026-12-18, PLTIRS-13958). The capture machine commits runner/driver-triage.json in its
// daytime checkpoints. When a board PR merged during the day also changed that ledger, the rebase
// at PUBLISH START stopped on it, sync_master aborted, and the night was baked on the old master:
// its pull request conflicted with master and could not merge (#425 on 2026-12-14, #428 on
// 2026-12-16). Both ledgers are maps of independent entries (one store, one conversation), so a
// textual conflict almost never means the same entry changed on both sides. This merges them per
// key, three-way, and git-sync.sh carries on with the rebase or stash restore.
//
// Per key: unchanged on one side → take the other side; changed on both → the newer timestamp
// (`at` for the triage ledger, `judged_at` for scores) wins, and the machine's side on a tie.
// "The machine's side" is stage 3 of the index: the commit being replayed in a rebase, and the
// stash in a stash restore. Nothing here invents an entry or edits one: every value written comes
// whole from one side.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { serializeScores } from "./scores-io.js";

// Ledgers this may resolve, with where their map lives, the field that dates an entry, and the
// exact format their writer uses (so a merge never rewrites the whole file).
export const LEDGERS = {
  "runner/driver-triage.json": {
    map: "stores",
    stamp: "at",
    write: (j) => JSON.stringify(j, null, 1),               // tools/balance.mjs, probe-generic.mjs
  },
  "runner/eval-scores.json": {
    map: null,
    stamp: "judged_at",
    write: (j) => serializeScores(j),                       // scores-io.js
  },
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Three-way merge of two maps of entries. `local` is the machine's side (stage 3).
export function mergeMaps(base, master, local, stamp) {
  base = base || {}; master = master || {}; local = local || {};
  const out = {};
  const keys = new Set([...Object.keys(master), ...Object.keys(local), ...Object.keys(base)]);
  for (const k of keys) {
    const b = base[k], m = master[k], l = local[k];
    let v;
    if (same(m, l)) v = m;
    else if (same(m, b)) v = l;                             // only the machine changed it
    else if (same(l, b)) v = m;                             // only master changed it
    else if (m === undefined || l === undefined) v = m === undefined ? l : m;   // edited vs deleted: keep the edit
    else v = String(m?.[stamp] || "") > String(l?.[stamp] || "") ? m : l;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Merge three parsed ledgers of the given kind. Keys outside the map (if any) follow the same rule.
export function mergeLedger(spec, base, master, local) {
  if (!spec.map) return mergeMaps(base, master, local, spec.stamp);
  const top = mergeMaps(base, master, local, "\u0000");      // no stamp: ties go to the machine
  top[spec.map] = mergeMaps(base?.[spec.map], master?.[spec.map], local?.[spec.map], spec.stamp);
  return top;
}

function stage(n, file) {
  try { return JSON.parse(execFileSync("git", ["show", `:${n}:${file}`], { maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] }).toString()); }
  catch { return n === 1 ? {} : null; }                      // no base = added on both sides
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const spec = LEDGERS[file];
  if (!spec) { console.error(`ledger-merge: ${file} is not a ledger this can merge`); process.exit(2); }
  const base = stage(1, file), master = stage(2, file), local = stage(3, file);
  if (!master || !local) { console.error(`ledger-merge: ${file}: one side is missing or not JSON`); process.exit(1); }
  writeFileSync(file, spec.write(mergeLedger(spec, base, master, local)));
  execFileSync("git", ["add", "--", file]);
}
