import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { SHOPPING_THEMES } from "./pools.js";
import { asksForAdd, compareCart, blindCart, observeAdd, readCart } from "./cart-evidence.js";

const origin = "https://shop.test";
const page = (items, root = "/fr/") => ({
  evaluate: fn => vm.runInNewContext("(" + fn + ")()", {
    URL, AbortSignal, location: { origin }, window: { Shopify: { routes: { root } } },
    fetch: async (url, opts) => {
      assert.equal(url.href, origin + "/fr/cart.js");
      assert.equal(opts.method, "GET");
      return { ok:true, json:async () => ({ items, item_count:2, token:"private" }) };
    },
  }),
});

test("only explicit shopping adds trigger reads", () => {
  assert.equal(SHOPPING_THEMES.flatMap(theme => theme.turns).filter(asksForAdd).length, 4);
  assert.equal(asksForAdd("Don't add this to my cart"), false);
  assert.equal(asksForAdd("How do I add it to my cart?"), false);
  assert.equal(asksForAdd("Please just calculate, don't change my cart."), false);
});

test("localized read aggregates split lines, with no customer or token data", async () => {
  const item = { variant_id:42, quantity:1, properties:{ gift:"private" } };
  const cart = await readCart(page([item,item]));
  assert.deepEqual(JSON.parse(JSON.stringify(cart)), { origin, counts: { 42:2 } });
  assert.equal(await readCart(page([item])), null);
  assert.equal(await readCart(page([item,item], "//elsewhere.test/")), null);
  assert.equal(await readCart({ evaluate:async () => { throw Error("navigation"); } }), null);
});

test("compare per variant even if totals match, reveal only the observation to the judge", () => {
  const before = { origin, counts:{ 42:1 } };
  const diff = counts => compareCart(before, { origin, counts });
  assert.equal(diff({42:1}).status, "unchanged");
  assert.equal(diff({43:1}).status, "other-change");
  assert.equal(diff({42:3}).status, "other-change");
  assert.deepEqual(diff({42:2}).changes, [{ variant:"42", before:1, after:2 }]);
  assert.deepEqual(blindCart(diff({42:2})), { cartObservation:"one-unit-increase" });
  assert.equal(compareCart(null,before).status, "unknown");
  assert.equal(compareCart(before,{ origin:"https://other.test" }).status, "unknown");
  assert.deepEqual(blindCart(undefined), {});
});

test("one delayed read can observe an asynchronous add", async () => {
  let reads = 0;
  const before = { origin, counts:{} };
  const result = await observeAdd({ evaluate:async () => ++reads === 1 ? before : { origin, counts:{42:1} } }, before);
  assert.equal(result.status, "one-unit-increase");
  assert.equal(reads, 2);
});
