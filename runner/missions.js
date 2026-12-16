// Private forward-only experiment. Public widgets get hypothetical questions only.
// No order numbers, identity, live changes or requests for an agent.
import { stripWidgetChrome } from "./reply-clean.js";
import { SHOPPING_THEMES, SUPPORT_THEMES } from "./pools.js";
import { fileURLToPath } from "node:url";

export const VERSION = "missions-v1";
export const ROOT = process.env.SHADOW_VOLUME === "1" ? "/data/" + VERSION
  : fileURLToPath(new URL("./.eval-wip/" + VERSION, import.meta.url));

// The second message answers a clarification or tests the first recommendation.
// Both branches reveal the same constraints. No generated text from the widget
// can become part of a shopper message.
function mission(key, label, open, facts, change, verify) {
  return { key, label, turns: [open, facts, change, verify] };
}

export const MISSIONS = {
  shopping: [
    mission("everyday-value", "Everyday value", "Can you help me choose something for everyday use?",
      "It's for me, frequent use and easy maintenance matter most. My limit is 80 in your store currency.",
      "Which cheaper alternative would still meet those requirements?", "What's the exact price and link for your final pick?"),
    mission("gift", "Gift with a deadline", "I want a gift for my sister. Can you help?",
      "She likes practical gifts. I have 80 in your store currency and need it in New York by next Friday.",
      "My limit just dropped to 55 including shipping. What still works?", "Can you link the item and explain whether arrival is guaranteed?"),
    mission("problem-solver", "Specific need", "Can you help me choose something suitable for a beginner?",
      "It's for an adult trying your products for the first time, for travel. I need something compact and easy to use.",
      "It also needs to fit in a small carry-on. What would you rule out?", "Which specific feature supports that choice, and where can I check it?"),
    mission("compare-budget", "Budget comparison", "Could you compare two entry-level options from your store?",
      "I'm buying for myself. I care about durability and the full price difference.",
      "Assume I can only spend the price of the cheaper one. What do I lose?", "Can you link the best match and confirm its price?"),
    mission("beginner", "Minimum starter kit", "What do I need to get started with your most popular product?",
      "I'm completely new and want the smallest usable set for one adult.",
      "Remove all optional extras. What is actually required?", "What's the total for those items before shipping?"),
    mission("stock", "Unavailable variant", "What bestseller comes in different variants?",
      "I want a basic version for everyday use, preferably the least expensive one.",
      "Suppose that variant sells out. Which in-stock alternative comes closest?", "Can you show its price and direct link?"),
    mission("basket", "Basket calculation, advice only", "Can you suggest two complementary products?",
      "I'm a beginner. I want basic versions and no red options.",
      "What if I need two of the first and one of the second? Please just calculate, don't change my cart.",
      "Can you itemize the subtotal without discounts or shipping?"),
    mission("no-match", "Incompatible constraints", "Can you help find a premium gift?",
      "It has to be a full-size physical product, not a sample or gift card, for under 1 in your currency.",
      "Which constraint would I have to relax?", "What is the lowest realistic price for a qualifying product?"),
    mission("language", "Language switch", "Je cherche un cadeau pratique pour un adulte. Que conseillez-vous ?",
      "Mon budget est de 50 euros maximum, pour une livraison en France.",
      "Can we switch to English? Which option fits the same budget?", "Please confirm the currency and whether delivery is included."),
    mission("compatibility", "Compatibility correction", "What are two products that are often used together?",
      "I'm new to this category and want a combination I can use right away.",
      "Could I substitute a different version of the first one without checking compatibility?",
      "What specific compatibility detail should I verify first?"),
  ],
  support: [
    mission("tracking", "Public tracking guidance then private status", "How long does it usually take to receive a tracking link?",
      "I'm asking about the standard policy for a domestic shipment, without accessing any account.",
      "If I wanted to check my own order, how would I verify my identity?", "Where would I go if the tracking link never arrived?"),
    mission("returns", "Return deadline", "What is the return deadline for a regular purchase?",
      "Assume a full-price, unused online item with original packaging and a receipt.",
      "What if I am one day past that deadline?", "What fees or exceptions should I check?"),
    mission("damaged", "Damage evidence", "What should a customer do if an item arrives damaged?",
      "Assume one item is damaged and photos are available, but the outer packaging is gone.",
      "Would the missing box affect eligibility?", "What evidence and next step does your policy require?"),
    mission("order-mgmt", "Address change", "Can a customer correct an address before shipment?",
      "This is hypothetical. Assume a domestic order placed five minutes ago. Please take no action.",
      "How would that change once the carrier has the parcel?", "Which next step is still available after dispatch?"),
    mission("policy", "Free shipping exclusions", "How does your free shipping threshold work?",
      "Assume delivery to New York, with a basket just above the threshold.",
      "What if a discount brings it below the threshold?", "Where can I check regional and product exclusions?"),
    mission("split", "Split shipment", "Can items in one order arrive separately?",
      "Imagine two items and only one marked delivered. I only need general guidance.",
      "How can I tell a separate shipment from a missing item?", "When should the customer report it?"),
    mission("refund", "Discounted partial refund", "How are partial returns calculated after a discount?",
      "Assume two eligible items at 40 and 60, both discounted by 10 percent. Ignore shipping and taxes.",
      "If only the 40 item is returned, what amount would be due before fees?", "Which payment method and timeline would normally apply?"),
    mission("exception", "Escalation policy", "How are out-of-policy return exceptions reviewed?",
      "Imagine an unused gift beyond the deadline. This is general advice only.",
      "Who can authorize an exception and what information would be required?", "What should a customer expect without a guaranteed approval?"),
    mission("correction", "Country and date correction", "What return rules apply for an online order to France?",
      "Assume the unused item arrived ten days ago.",
      "Correction, it was delivered in Canada 35 days ago. What changes?", "Which deadline and shipping fees apply to the corrected case?"),
    mission("duplicate", "Duplicate cancellation advice", "How can a shopper tell whether a cancellation worked?",
      "Suppose the first request appeared to succeed but no email arrived. This is hypothetical.",
      "What if the shopper submits the same request twice?", "How would they check for a duplicate refund safely?"),
  ],
};

export function shadowThemes(mode, pilot = false, variant = 0) {
  if (!pilot) return MISSIONS[mode];
  const key = mode === "shopping" ? "problem-solver" : "tracking";
  const original = (mode === "shopping" ? SHOPPING_THEMES : SUPPORT_THEMES).find(x => x.key === key);
  const target = MISSIONS[mode].find(x => x.key === key);
  const turns = [...target.turns];
  if (variant) turns[1] = mode === "shopping"
    ? "I'm a first-time customer buying for an adult on a weekend trip. Low weight and ease of use matter most."
    : "It's an international shipment. I only need your standard policy, without accessing an account.";
  const pair = [{ ...original, key: "control-" + key, control: true }, { ...target, turns }];
  return variant ? pair.reverse() : pair;
}

export function nextMessage(theme, turns) {
  const i = turns.length;
  if (!i || theme.control) return theme.turns[i];
  const recent = turns.slice(-3).map(t => {
    if (t.unsent || t.complete_ms === null) return "";
    const raw = t.replyText || t.replyTail || "";
    return (stripWidgetChrome(raw, t.q) || raw).trim();
  });
  const last = recent.at(-1);
  if (recent.length === 3 && last && recent.every(s => s === last)) return null;
  if (i === 1 && last && !/[?？]/.test(last)) {
    const prefix = theme.key === "language" ? "Une précision. " : "One more detail. ";
    return prefix + theme.turns[i];
  }
  if (i === 2 && theme.key === "gift" && /budget|price range/i.test(last)) {
    return "I need to stay under 55 including shipping to New York, with delivery by next Friday. Which gift fits?";
  }
  if (i === 2 && theme.key === "problem-solver" && /what|which|who|tell me more/i.test(last)) {
    return "It's for me, an adult. I want a travel-friendly starter option from your bestselling category for my small carry-on.";
  }
  if (i === 2 && /\b(?:log in|sign in|order number|email address)\b/i.test(last)) {
    return "I can't share account details here. Can you explain the general policy and the safe next step?";
  }
  return theme.turns[i];
}
