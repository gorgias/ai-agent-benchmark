// scores-io.test.js — eval-scores.json is written one conversation per line, and stays under
// GitHub's 100 MiB per-file push limit (see scores-io.js for why).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { serializeScores } from "./scores-io.js";

const entry = (total, evidence) => ({
  v: 2, mode: "support", rubric: { answer: 30, close: 5 }, total,
  checks: { a_direct: { pass: true, evidence } },
  learning: "line one\nline two", judged_at: null,
});

test("round-trips through JSON.parse with keys in insertion order", () => {
  const all = {
    "2026-07-01/b-store-support-policy.json": entry(77, 'quote with "double quotes" and a \\ backslash'),
    "2026-07-01/a-store-shopping-gift.json": entry(12, "multi\nline\nevidence, with a comma"),
    "2026-12-09/c-store-support-returns.json": entry(0, "unicode — ’ é 日本"),
  };
  const text = serializeScores(all);
  const back = JSON.parse(text);
  assert.deepEqual(back, all);
  assert.deepEqual(Object.keys(back), Object.keys(all));
});

test("writes exactly one line per conversation", () => {
  const all = { "d/a.json": entry(1, "x\ny"), "d/b.json": entry(2, "z"), "d/c.json": entry(3, "{}[],") };
  const lines = serializeScores(all).split("\n");
  assert.equal(lines[0], "{");
  assert.equal(lines[lines.length - 2], "}");
  assert.equal(lines[lines.length - 1], "");            // file ends with a newline
  assert.equal(lines.length, Object.keys(all).length + 3);
  for (const [i, k] of Object.keys(all).entries()) assert.ok(lines[i + 1].startsWith(` ${JSON.stringify(k)}: {`));
});

test("adding a night only appends lines — earlier lines are byte-identical", () => {
  const before = { "d1/a.json": entry(1, "x"), "d1/b.json": entry(2, "y") };
  const after = { ...before, "d2/a.json": entry(3, "z") };
  const b = serializeScores(before).split("\n"), a = serializeScores(after).split("\n");
  assert.equal(a[1], b[1]);
  assert.equal(a[2], b[2] + ",");                        // only the trailing comma of the last old entry moves
  assert.equal(a.length, b.length + 1);
});

test("an empty score set is still valid JSON", () => {
  assert.deepEqual(JSON.parse(serializeScores({})), {});
});

test("the committed eval-scores.json is in this format and under GitHub's 100 MiB limit", () => {
  const url = new URL("./eval-scores.json", import.meta.url);
  const raw = readFileSync(url, "utf8");
  assert.equal(raw, serializeScores(JSON.parse(raw)), "eval-scores.json was not written by serializeScores()");
  assert.ok(statSync(url).size < 100 * 1024 * 1024, "eval-scores.json is 100 MiB or more — GitHub will reject the push");
});
