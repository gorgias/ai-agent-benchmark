import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { qualityReply, verifiedReply } from "./quality-reply.js";

const q = "Can you help me find a better size?";
const answer = "The longer sleeve is available in the large size.";
const text = [q, answer].join("\n");
test("an exact new shopper echo can anchor a short answer without inventing timing", () => {
  const reply = verifiedReply("Welcome", { text }, q);
  assert.equal(reply, answer);
  const t = { q, by: "ai", complete_ms: null, qualityReply: reply };
  assert.equal(qualityReply(t), answer);
  assert.equal(t.complete_ms, null);
  for (const patch of [{ by:"human" }, { unsent:true }, { error:"timeout" }, { handover:true }])
    assert.equal(qualityReply({ ...t, ...patch }), "");
  assert.equal(qualityReply({ ...t, complete_ms: 123, replyText: "A measured answer." }), "A measured answer.");
});

test("reject repeated, stale, incomplete, busy, unavailable and unanchored reads", () => {
  for (const s of [{ text, generating:true }, { text, unavailable:true }, { text:q },
    { text:answer }, { text:text.slice(0,-1) }, { text:text+"\n"+q }, { text:q+"\nView cart\nCheckout" }])
    assert.equal(verifiedReply("Welcome", s, q), "");
  for (const before of ["", q, answer]) assert.equal(verifiedReply(before, { text }, q), "");
});

test("a published short cart reply needs fresh capture proof", () => {
  const raw = new URL("./results/2026-12-13/conv/repai-theradome-shopping-everyday-value.json", import.meta.url);
  const turn = JSON.parse(readFileSync(raw)).turns[5];
  assert.equal(qualityReply(turn), "");
  const candidate = verifiedReply("Theradome Chat", { text:turn.replyText }, turn.q);
  assert.match(candidate, /^I have added .*PRO LH80.*cart!$/);
});
