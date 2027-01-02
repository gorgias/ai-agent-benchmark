// Capture coverage is a diagnostic, separate from quality and automation.
import { isAck, isGen, isNoAnswer } from "./classify.js";
import { stripWidgetChrome } from "./reply-clean.js";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

function usable(text, q) {
  const clean = stripWidgetChrome(text || "", q);
  return !!clean && !isGen(text) && !isAck(clean) && !isNoAnswer(clean);
}

// Retry the final transcript read in the same turn. No send callback, no new
// cold conversation and no change to timing. Prefer only stable, anchored text.
export async function finalRead(read, before, q, timing, sleep) {
  const first = await read();
  if (first.unavailable || timing.widget_unavailable || timing.error || timing.scope_missing) return first;
  if (timing.complete_ms != null && !first.generating && first.text && first.text !== before
      && usable(first.text, q)) return first;
  const question = q.trim().toLowerCase();
  if (!question || !before.trim() || before.toLowerCase().includes(question)) return first;
  let previous = "";
  for (let n = 1; n <= 3; n++) {
    await sleep(500);
    const current = await read();
    timing.captureReads = n;
    if (current.unavailable) return current;
    const lines = (current.text || "").split("\n");
    const hits = lines.flatMap((line, i) => line.trim().toLowerCase() === question ? [i] : []);
    const suffix = hits.length === 1 && lines.slice(hits[0] + 1).join("\n").trim();
    if (!current.generating && suffix && !before.includes(suffix) && usable(suffix, q)) {
      if (previous === suffix) {
        timing.captureReadChanged = current.text !== first.text;
        return current;
      }
      previous = suffix;
    } else previous = "";
  }
  return first;
}

export function captureStatus(t) {
  if (t.unsent || t.by !== "ai") return "excluded";
  if (t.error || t.scope_missing || t.widget_unavailable) return "unreadable";
  const prose = usable(t.replyText || t.replyTail, t.q);
  if (t.complete_ms != null) return prose ? "timedText" : "timedEmpty";
  if (t.qualityReply && !t.handover) return "verifiedUntimed";
  return prose ? "untimedText" : "untimedEmpty";
}

export function audit(root) {
  const rows = new Map();
  for (const day of readdirSync(root).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort()) {
    const dir = path.join(root, day, "conv");
    if (!readdirSync(path.join(root, day)).includes("conv")) continue;
    for (const f of readdirSync(dir).filter(x => x.endsWith(".json"))) {
      const c = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      const vendor = c.vendor || "(unknown)";
      if (!rows.has(vendor)) rows.set(vendor, { vendor, conversations:0, emptySessions:0,
        sentAI:0, timedText:0, timedEmpty:0, verifiedUntimed:0, untimedText:0, untimedEmpty:0,
        unreadable:0, excluded:0, retried:0, changed:0 });
      const row = rows.get(vendor);
      row.conversations++;
      if (!c.turns?.some(t => !t.unsent && t.by === "ai")) row.emptySessions++;
      for (const t of c.turns || []) {
        const status = captureStatus(t);
        row[status]++;
        if (status === "excluded") continue;
        row.sentAI++;
        if (t.captureReads) row.retried++;
        if (t.captureReadChanged) row.changed++;
      }
    }
  }
  return [...rows.values()].sort((a,b) => a.vendor.localeCompare(b.vendor)).map(r => ({
    ...r, coverage: r.sentAI ? (r.timedText + r.verifiedUntimed) / r.sentAI : null,
  }));
}

// node runner/capture-audit.js [results-directory]
// Includes invalid sessions. Untimed text may be stale and is never credited on its own.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2] || fileURLToPath(new URL("./results", import.meta.url));
  console.log(JSON.stringify(audit(root), null, 2));
}
