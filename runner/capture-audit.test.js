import test from "node:test";
import assert from "node:assert/strict";
import { captureStatus, finalRead } from "./capture-audit.js";

const q = "Does this come in green?";
const answer = "The green model is in stock and ships today.";
const before = "Welcome to the store";
const reply = { text:[before, q, answer].join("\n") };
const pause = async () => {};

test("recover a transient read failure only after two matching new replies", async () => {
  const reads = [{ text:"" }, reply, reply];
  const timing = { complete_ms:null };
  assert.equal(await finalRead(async () => reads.shift(), before, q, timing, pause), reply);
  assert.deepEqual(timing, { complete_ms:null, captureReads:2, captureReadChanged:true });
});

test("bound the retry and decline unstable or stale responses", async () => {
  const first = { text:before };
  for (const sample of [{text:answer}, { ...reply, generating:true }, {text:q+"\n"+before}]) {
    let count = 0;
    const result = await finalRead(async () => count++ ? sample : first, before, q, {}, pause);
    assert.equal(result, first);
    assert.equal(count, 4);
  }
});

test("healthy reads and terminal failures need no retry", async () => {
  for (const timing of [{complete_ms:300}, {widget_unavailable:true}, {error:"send"}, {scope_missing:true}])
    assert.equal(await finalRead(async () => reply, before, q, timing, assert.fail), reply);
});

test("raw untimed text stays ambiguous and skipped turns are excluded", () => {
  const t = { by:"ai", q, replyText:answer };
  assert.equal(captureStatus(t), "untimedText");
  assert.equal(captureStatus({...t,qualityReply:answer}), "verifiedUntimed");
  assert.equal(captureStatus({...t,complete_ms:0}), "timedText");
  assert.equal(captureStatus({...t,complete_ms:33,replyText:""}), "timedEmpty");
  assert.equal(captureStatus({...t,by:"human"}), "excluded");
  assert.equal(captureStatus({...t,unsent:true}), "excluded");
  assert.equal(captureStatus({...t,scope_missing:true}), "unreadable");
});
