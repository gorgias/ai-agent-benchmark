// Private boards only. Group by arm before scoring, never read the historical cache.
import { deriveOutcome } from "./conversation-outcome.js";
import { connectivityFail } from "./classify.js";
import { LANE_W, speedScore } from "./lane-weights.js";
import { VERSION } from "./missions.js";
import { rankCutoff } from "./ranking-window.js";

export function credit(outcome, verdict) {
  // Option A keeps existing credit pending judgement, with a separate missing count.
  return outcome === "automated" && verdict !== "failed" && verdict !== "deflected";
}

const mean = xs => xs.reduce((sum, n) => sum + n, 0) / xs.length;
const round1 = x => Math.round(x * 10) / 10;
const group = (xs, fn) => Map.groupBy(xs, fn);

function summarize(rows, mode) {
  const measured = rows.filter(r => r.engaged);
  const auto = measured.filter(r => r.automated);
  const pending = auto.filter(r => !r.verdict).length;
  const rates = [auto.length, auto.filter(r => r.credit).length]
    .map(n => measured.length ? Math.round(100 * n / measured.length) : null);
  const quality = [], latency = [];
  for (const batch of group(measured, r => r.run).values()) {
    const q = batch.map(r => r.quality).filter(Number.isFinite);
    const ms = batch.flatMap(r => r.ms);
    if (q.length) quality.push(Math.round(mean(q)));
    if (ms.length) latency.push(round1(Math.round(mean(ms)) / 1000));
  }
  const q = quality.length ? Math.round(mean(quality)) : null;
  const l = latency.length ? round1(mean(latency)) : null;
  const w = LANE_W[mode];
  const [baseline, optionA] = rates.map(a => a == null || q == null || l == null ? null
    : Math.round(w.a * a + w.q * q + w.s * speedScore(l)));
  const judged = measured.filter(r => r.verdict);
  const stores = new Set(judged.map(r => r.store)).size;
  return { attempts: rows.length, engaged: measured.length, judged: judged.length, stores,
    automated: auto.length, pending, removed: auto.filter(r => !r.credit).length,
    originalRate: rates[0], correctedRate: rates[1], quality: q, seconds: l, baseline, optionA,
    eligible: judged.length >= 15 && stores >= 3 && optionA != null };
}

export function observe(conv, score) {
  if (conv.experiment?.version !== VERSION || (score && score.experiment !== VERSION)) {
    throw Error("Refusing to mix experiment versions");
  }
  const { mode, vendor, date, key, experiment } = conv;
  const excluded = conv.widget_unavailable || conv.gate_blocked || conv.provider_mismatch ||
    conv.widget_absent || connectivityFail(conv.turns);
  const outcome = excluded ? "excluded" : deriveOutcome(conv).outcome;
  const verdict = score?.resolution_class;
  return { mode, vendor, date, store: key, run: [date, key, experiment.cohort].join("/"),
    arm: experiment.cohort === "full" ? "full" : experiment.arm,
    engaged: ["automated", "deflected", "handover"].includes(outcome),
    automated: outcome === "automated", credit: credit(outcome, verdict),
    verdict, quality: score?.total,
    ms: conv.turns.filter(t => t.by === "ai" && !t.unsent && Number.isFinite(t.complete_ms)).map(t => t.complete_ms) };
}

function rank(list) {
  for (const metric of ["baseline", "optionA"]) {
    for (const row of list) {
      row[metric + "Rank"] = row.eligible ? 1 + list.filter(x => x.eligible && x[metric] > row[metric]).length : null;
    }
  }
  return list.sort((a, b) => (b.optionA ?? -1) - (a.optionA ?? -1));
}

export function buildBoards(rows, through) {
  const from = rankCutoff(through);
  const window = rows.filter(r => r.date >= from && r.date <= through);
  const paired = new Set();
  for (const [k, pair] of group(window, r => r.run + "/" + r.mode)) {
    if (pair.length === 2 && pair.every(r => r.engaged) && new Set(pair.map(r => r.arm)).size === 2) paired.add(k);
  }
  const boards = {};
  for (const [arm, sample] of group(window, r => r.arm)) {
    const selected = arm === "full" ? sample : sample.filter(r => paired.has(r.run + "/" + r.mode));
    const board = boards[arm] = { captures: sample.length, selected: selected.length };
    for (const mode of ["shopping", "support"]) {
      board[mode] = rank(Array.from(group(selected.filter(r => r.mode === mode), r => r.vendor),
        ([vendor, rs]) => ({ vendor, ...summarize(rs, mode) })));
    }
    const both = board.shopping.filter(x => x.eligible).flatMap(x => {
      const y = board.support.find(s => s.vendor === x.vendor && s.eligible);
      if (!y) return [];
      return [{ vendor: x.vendor, eligible: true, baseline: Math.round((x.baseline + y.baseline) / 2),
        optionA: Math.round((x.optionA + y.optionA) / 2) }];
    });
    board.overall = rank(both);
  }
  return { version: VERSION, from, through, boards };
}
