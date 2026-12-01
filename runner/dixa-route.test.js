import { test } from "node:test";
import assert from "node:assert/strict";
import { pickDixaRoute } from "./vendors.js";

// Menus captured in the 2026-12-01 Dixa pilot. One neutral lane option, never a topic answer.
test("Dixa routing picks one neutral lane option", () => {
  const royal = ["Close widget", "Where is my order?", "Returns", "Claims", "Other", "I am purchasing as a business"];
  assert.equal(pickDixaRoute(royal, "shopping"), "Other");
  assert.equal(pickDixaRoute(royal, "support"), "Where is my order?");
  const tink = ["Widget schließen", "Kundenservice 👋", "Produktberatung 💁"];
  assert.equal(pickDixaRoute(tink, "shopping"), "Produktberatung 💁");
  assert.equal(pickDixaRoute(tink, "support"), "Kundenservice 👋");
  const freddie = ["Manage My Subscription", "Delivery", "Flowers", "Coupons and Offers", "Send a Gift"];
  assert.equal(pickDixaRoute(freddie, "shopping"), "Flowers");
  assert.equal(pickDixaRoute(freddie, "support"), "Delivery");
  // no neutral option → no click (store stays unmeasurable rather than taking an answer chip)
  assert.equal(pickDixaRoute(["Returns", "Coupons and Offers"], "shopping"), null);
});
