import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHECKS } from "./eval-score.js";
import { MISSIONS, VERSION } from "./missions.js";

test("private pack, merge, resume and comparison leave public data alone", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "missions-test-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const here = new URL(".", import.meta.url);
  fs.mkdirSync(path.join(cwd, "tools"));
  const files = fs.readdirSync(here).filter(f => f.endsWith(".js") && !f.endsWith(".test.js"));
  for (const f of [...files, "package.json", "tools/shadow-board.mjs"]) {
    fs.copyFileSync(new URL(f, here), path.join(cwd, f));
  }
  const run = (...args) => execFileSync(process.execPath, args, {
    cwd, env: { ...process.env, SHADOW_VOLUME: "0" }, stdio: "pipe", encoding: "utf8",
  });
  const date = "2026-12-16";
  const root = path.join(cwd, ".eval-wip", VERSION);
  const dir = path.join(root, "results", date, "conv");
  fs.mkdirSync(dir, { recursive: true });
  const publicFile = path.join(cwd, "eval-scores.json");
  const original = '{"existing":{"total":71}}';
  fs.writeFileSync(publicFile, original);
  for (const [mode, themes] of Object.entries(MISSIONS)) {
    for (const theme of themes) {
      const row = { mode, theme: theme.key, key: "sample", date, vendor: "ExampleVendor", store: "ExampleStore",
        experiment: { version: VERSION, cohort: "full", arm: "missions" },
        turns: [{ by: "ai", turn: 1, complete_ms: 2500, q: theme.turns[0],
          replyText: "ExampleStore ships all standard domestic orders in three business days with ExampleVendor." }] };
      fs.writeFileSync(path.join(dir, "sample-" + mode + "-" + theme.key + "-full.json"), JSON.stringify(row));
    }
  }
  run("eval-pack.js", "batch", "20", "--shadow");
  const batch = path.join(cwd, "batch");
  const blind = fs.readFileSync(path.join(batch, "batch-001.json"), "utf8");
  assert.doesNotMatch(blind, /ExampleVendor|ExampleStore|sample-shopping/);
  const packets = JSON.parse(blind);
  assert.equal(packets.length, 20);
  // Synthetic verdicts only. Exercise the same serializer and deterministic gates as the live judge.
  const scores = packets.map(({ k, mode }) => ({
    k, mode, learning: "fixture", resolution_class: "failed",
    checks: Object.fromEntries(Object.keys(Object.assign({}, ...Object.values(CHECKS[mode])))
      .map(check => [check, { pass: false, evidence: "" }])),
  }));
  fs.writeFileSync(path.join(batch, "scored-001.json"), JSON.stringify(scores));
  assert.throws(() => run("eval-merge.js", "batch"), /Score cache and batch version differ/);
  run("eval-merge.js", "batch", "--shadow");
  assert.match(run("eval-pack.js", "next", "20", "--shadow"), /^0 conversations/);
  run("tools/shadow-board.mjs");
  const result = JSON.parse(fs.readFileSync(path.join(root, "comparison.json"), "utf8"));
  for (const mode of ["shopping", "support"]) {
    const [row] = result.boards.full[mode];
    assert.deepEqual([row.engaged, row.removed, row.originalRate, row.correctedRate], [10, 10, 100, 0]);
  }
  assert.equal(fs.readFileSync(publicFile, "utf8"), original);
  assert.equal(fs.existsSync(path.join(cwd, "results")), false);
});
