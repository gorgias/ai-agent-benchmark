// Timing and quality have different evidence requirements. Never infer a timestamp
// or recover an old timeout from replyTail (which may contain the previous turn).
import { isAck, isGen, isNoAnswer } from "./classify.js";
import { stripWidgetChrome, LOGIN_GATE } from "./reply-clean.js";

const normalize = s => s.trim().replace(/\s+/g, " ").toLowerCase();

export function verifiedReply(before, snapshot, q) {
  if (!before?.trim() || !snapshot?.text || snapshot.unavailable || snapshot.generating || !q?.trim()) return "";
  const question = normalize(q);
  const old = normalize(before);
  const lines = snapshot.text.split("\n");
  const echoes = lines.flatMap((line, i) => normalize(line) === question ? [i] : []);
  if (echoes.length !== 1 || old.includes(question)) return "";
  const suffix = lines.slice(echoes[0] + 1).join("\n").trim();
  if (!suffix || isGen(suffix) || isNoAnswer(suffix) || LOGIN_GATE.test(suffix)) return "";
  const text = stripWidgetChrome(suffix, q).trim();
  // Require sentence-like prose, never a chip, price, partial stream or repeated scrollback.
  if (text.length < 32 || text.length > 4000 || !/[.!?。！？]["'”’)]?$/u.test(text)
      || isAck(text) || isNoAnswer(text) || isGen(text) || normalize(text).includes(question)
      || text.split("\n").some(line => line.trim() && old.includes(normalize(line)))) return "";
  return text;
}

export function qualityReply(t) {
  if (t.unsent) return "";
  if (t.complete_ms != null) return stripWidgetChrome(t.replyText || t.replyTail, t.q);
  if (t.by !== "ai" || t.error || t.widget_unavailable || t.scope_missing || t.handover) return "";
  return typeof t.qualityReply === "string" ? t.qualityReply : "";
}
