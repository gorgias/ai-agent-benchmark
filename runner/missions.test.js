import test from "node:test";
import assert from "node:assert/strict";
import { MISSIONS, VERSION, nextMessage, shadowThemes } from "./missions.js";
import { credit, buildBoards, observe } from "./shadow-board.js";
import { SHOPPING_THEMES, SUPPORT_THEMES } from "./pools.js";

test("20 private missions and intact fixed controls", () => {
  assert.equal(SHOPPING_THEMES.length, 6);
  assert.equal(SUPPORT_THEMES.length, 5);
  for (const mode of ["shopping", "support"]) {
    const pool = shadowThemes(mode);
    assert.equal(pool.length, 10);
    assert.equal(new Set(pool.map(t => t.key)).size, 10);
    assert.ok(pool.every(t => t.turns.length === 4));
    const [control, mission] = shadowThemes(mode, true, 0);
    const [variant, repeat] = shadowThemes(mode, true, 1);
    assert.equal(control.turns.length, 10);
    assert.deepEqual(control, repeat);
    assert.notEqual(variant.turns[1], mission.turns[1]);
  }
});

test("clarifications, login gates and repeating replies stay on a bounded script", () => {
  const mission = MISSIONS.shopping[2];
  const turn = replyText => ({ q: "Hi", replyText });
  assert.match(nextMessage(mission, [turn("Who is this for?")]), /adult/);
  assert.match(nextMessage(mission, [turn("Try this one."), turn("Please log in to continue")]), /general policy/);
  assert.equal(nextMessage(mission, Array(3).fill(turn("What size do you need?"))), null);
});

test("option A only removes explicit failures and deflections from automated credit", () => {
  for (const outcome of ["handover", "deflected", "no_answer"]) assert.equal(credit(outcome, "resolved"), false);
  for (const verdict of ["resolved", "partial", undefined]) assert.equal(credit("automated", verdict), true);
  for (const verdict of ["failed", "deflected"]) assert.equal(credit("automated", verdict), false);
  assert.throws(() => observe({}, null), /mix/);
});

const date = "2026-12-16";
function sample(i, verdict, mode = "shopping") {
  return observe({ mode, date, vendor: "Example", key: "store-" + i % 3,
    experiment: { version: VERSION, arm: "missions", cohort: "full" },
    turns: [{ q: "How soon?", by: "ai", complete_ms: 3000, replyText: "We typically ship within two business days." }] },
    verdict && { experiment: VERSION, total: 80, resolution_class: verdict });
}

test("same denominator, frozen quality and latency, shared ranks, separate arms", () => {
  const rows = ["shopping", "support"].flatMap(mode => Array.from({ length: 16 },
    (_, i) => sample(i, i === 15 ? undefined : i < 5 ? "failed" : "partial", mode)));
  const copy = rows.map(x => ({ ...x, vendor: "Other", run: "x" + x.run }));
  const { boards } = buildBoards([...rows, ...copy, { ...rows[0], arm: "missions", run: "unpaired" },
    { ...rows[0], date: "2025-01-01" }], date);
  const x = boards.full.shopping[0];
  assert.deepEqual([x.engaged, x.originalRate, x.correctedRate, x.pending, x.removed], [16,100,69,1,5]);
  assert.deepEqual([x.quality, x.seconds, x.baseline, x.optionA], [80,3,93,81]);
  assert.equal(boards.full.support[0].optionA, 77);
  assert.deepEqual(boards.full.overall.map(r => [r.optionA, r.optionARank]), [[79,1],[79,1]]);
  assert.equal(boards.missions.selected, 0);
});

test("incomplete pairs never rank and one store cannot reach the floor alone", () => {
  const mission = { ...sample(1, "resolved"), arm: "missions" };
  const control = { ...mission, arm: "control" };
  const { boards } = buildBoards([mission, control, ...Array(18).fill(sample(2, "partial"))], date);
  assert.equal(boards.control.selected, 1);
  assert.equal(boards.missions.selected, 1);
  assert.equal(boards.full.shopping[0].optionARank, null);
});
