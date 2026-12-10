// Unit tests for the bake-time hand-off re-derivation.  Run:  node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { rederiveHandover, deriveOutcome } from "./conversation-outcome.js";

const conv = (turns) => ({ key: "fx-store", vendor: "Fx", store: "Fx", widget: "none", turns });

test("rederiveHandover: a missed human take-over becomes the handover; later replies are the human's", () => {
  const c = conv([
    { turn: 1, by: "ai", complete_ms: 9000, handover: false, q: "Refund time?", replyText: "Refunds take 5 business days once we receive the item back at our warehouse." },
    { turn: 2, by: "ai", complete_ms: 23000, handover: false, q: "Exchange?", replyText: "I'll hand you over to an agent now.\nAn agent is joining\nYou are in a queue." },
    { turn: 3, by: "ai", complete_ms: 35000, handover: false, q: "Final sale?", replyText: "Eloise H\n•\nLive Agent\nUnfortunately not." },
  ]);
  const o = deriveOutcome(c);
  assert.equal(o.outcome, "handover");
  assert.equal(c.turns[1].handover, true);
  assert.equal(c.turns[2].by, "human");
  assert.equal(c.turns[2].complete_ms, null);
  assert.deepEqual(rederiveHandover(c), []);   // idempotent
});

test("rederiveHandover: a stored 'handover' that was only an offer is the AI's reply again (still not automated)", () => {
  const c = conv([
    { turn: 1, by: "ai", complete_ms: 8000, handover: false, q: "Hi", replyText: "Happy to help! Our best seller is the Classic Tee at $28, soft cotton, true to size." },
    { turn: 2, by: "human", complete_ms: 6000, ai_latency_ms: null, handover: true, handover_hit: "connect you with", q: "Warranty?", replyText: "I don't have warranty details for that item. If you'd like, I can connect you with someone who can confirm." },
    { turn: 3, by: "human", unsent: true, q: "Total?", replyTail: "(not sent — conversation was handed to a human)" },
  ]);
  const o = deriveOutcome(c);
  assert.equal(c.turns[1].handover, false);
  assert.equal(c.turns[1].handover_offer, true);
  assert.equal(c.turns[1].by, "ai");
  assert.equal(c.turns[1].ai_latency_ms, 6000);
  assert.equal(o.outcome, "deflected");
  assert.equal(c.turns[2].unsent, true);        // a truncated conversation is re-labelled, never re-extended
});

test("rederiveHandover: a stored regex false positive is cleared", () => {
  const c = conv([
    { turn: 1, by: "human", complete_ms: 7000, handover: true, handover_hit: "share your order number? It should start with \"AL\" follow", q: "Damaged item?", replyText: "I'm sorry to hear that! Could you please share your order number? It should start with \"AL\" followed by 7 digits. Once I have that, I can guide you on the next steps." },
  ]);
  const o = deriveOutcome(c);
  assert.equal(c.turns[0].handover, false);
  assert.equal(c.turns[0].handover_rederived, "none");
  assert.equal(o.outcome, "automated");
});

// ---- offline auto-reply repeated across turns (2026-12-10 audit: zendesk-diptyqueparis) ----
import { convoValidity } from "./classify.js";
// The shape the Zendesk messenger transcript is captured in: echo, sender label, reply, composer.
const zd = (q, reply) => `You say:\n${q}\n\nSent · Just now\n\nDiptyque\n\nDiptyque says:\n${reply}\n\nJust now\n\nType a message`;
const AWAY_FR = "Nos conseillers étant momentanément indisponibles, nous vous invitons à remplir le formulaire ci-dessus ou à nous contacter pendant nos horaires d’ouverture. Notre équipe se fera un plaisir de revenir vers vous dans les meilleurs délais.";
const AWAY_EN = "Our advisors are currently unavailable. Please fill in the form above or contact us during our opening hours, and our team will get back to you as soon as possible.";
const QS = ["Where is my order?", "Can I return one item?", "Do you price match?", "How long is shipping?", "Can I change the address?"];

for (const [lang, away] of [["French", AWAY_FR], ["English", AWAY_EN]]) {
  test(`deriveOutcome: the same ${lang} offline auto-reply to every question is no_answer, not a fast automated answer`, () => {
    const c = conv(QS.map((q, i) => ({ turn: i + 1, by: "ai", complete_ms: 2400, ai_latency_ms: 2400, handover: false, q, replyText: zd(q, away) })));
    const o = deriveOutcome(c);
    assert.equal(o.outcome, "no_answer");
    assert.equal(o.automated, false);
    assert.equal(o.timed, 0);
    assert.ok(c.turns.every((t) => t.offline_form && t.complete_ms === null && t.ai_latency_ms === null));
    assert.equal(convoValidity(c.turns).valid, false);
    assert.equal(deriveOutcome(c).outcome, "no_answer");   // idempotent
  });
}

test("deriveOutcome: an echo-only replyText still counts as the repeated offline reply when its replyTail holds it", () => {
  const turns = QS.map((q, i) => ({ turn: i + 1, by: "ai", complete_ms: 2400, handover: false, q, replyText: zd(q, AWAY_FR) }));
  turns[3] = { turn: 4, by: "ai", complete_ms: 3700, handover: false, q: QS[3], replyText: `Sent · 9:15 AM\n${QS[3]}`, replyTail: zd(QS[3], AWAY_FR) };
  const c = conv(turns);
  assert.equal(deriveOutcome(c).outcome, "no_answer");
  assert.equal(c.turns[3].offline_form, true);
  assert.equal(c.turns[3].complete_ms, null);
});

test("deriveOutcome: real answers first, then the offline auto-reply on repeat = deflected, and only the real answers stay timed", () => {
  const real = ["Your order shipped yesterday and should arrive within 3 business days.", "Yes, you can return a single item within 30 days for a refund to the original card.", "We do not price match, but the bundle saves you 15% on those two items."];
  const c = conv(QS.map((q, i) => ({ turn: i + 1, by: "ai", complete_ms: 5000 + i, handover: false, q, replyText: zd(q, i < 3 ? real[i] : AWAY_EN) })));
  const o = deriveOutcome(c);
  assert.equal(o.outcome, "deflected");
  assert.equal(o.timed, 3);
  assert.deepEqual(c.turns.map((t) => !!t.offline_form), [false, false, false, true, true]);
  assert.equal(convoValidity(c.turns).valid, true);
});

test("deriveOutcome: a real answer that mentions opening hours or a contact form in passing stays automated", () => {
  const answers = [
    "Our boutiques are open Monday to Saturday, 10am to 7pm. Standard delivery takes 3 to 5 business days and returns are free within 30 days. There is also a contact form on the Help page if that is easier for you.",
    "Nos boutiques sont ouvertes du lundi au samedi de 10h à 19h. La livraison standard prend 3 à 5 jours ouvrés et les retours sont gratuits sous 30 jours. Un formulaire de contact est aussi disponible sur la page Aide si vous préférez.",
    // unavailability mentioned once, but the assistant answers
    "Our advisors are offline right now, but I can help with that: your order shipped yesterday and the tracking link is in your confirmation email.",
    "The candle burns for about 60 hours and the 190 g size is $74.",
    "Yes — gift wrapping is free on every order, just tick the box at checkout.",
  ];
  const c = conv(QS.map((q, i) => ({ turn: i + 1, by: "ai", complete_ms: 6000 + i, handover: false, q, replyText: zd(q, answers[i]) })));
  const o = deriveOutcome(c);
  assert.equal(o.outcome, "automated");
  assert.equal(o.timed, 5);
  assert.ok(c.turns.every((t) => !t.offline_form && t.complete_ms != null));
});

test("deriveOutcome: the same real answer given to two questions is not an offline reply", () => {
  const hours = "Our boutiques are open Monday to Saturday, 10am to 7pm, and the contact form on the Help page is answered within a day.";
  const c = conv([
    { turn: 1, by: "ai", complete_ms: 6000, handover: false, q: QS[0], replyText: zd(QS[0], hours) },
    { turn: 2, by: "ai", complete_ms: 6100, handover: false, q: QS[1], replyText: zd(QS[1], hours) },
    { turn: 3, by: "ai", complete_ms: 6200, handover: false, q: QS[2], replyText: zd(QS[2], "The 190 g candle is $74 and burns for about 60 hours.") },
  ]);
  const o = deriveOutcome(c);
  assert.equal(o.outcome, "automated");
  assert.equal(o.timed, 3);
});

test("deriveOutcome: an offline reply said once among real answers is left to the existing rules", () => {
  const c = conv([
    { turn: 1, by: "ai", complete_ms: 6000, handover: false, q: QS[0], replyText: zd(QS[0], "Your order shipped yesterday and should arrive within 3 business days.") },
    { turn: 2, by: "ai", complete_ms: 6100, handover: false, q: QS[1], replyText: zd(QS[1], "Our live agents are offline right now, but I can help with that: a single item can go back within 30 days. If you still want them, leave a message and they will get back to you tomorrow.") },
    { turn: 3, by: "ai", complete_ms: 6200, handover: false, q: QS[2], replyText: zd(QS[2], "We do not price match, but the bundle saves you 15% on those two items.") },
  ]);
  const o = deriveOutcome(c);
  assert.ok(c.turns.every((t) => !t.offline_form));
  assert.equal(o.timed, 3);
  assert.equal(o.outcome, "automated");
});
