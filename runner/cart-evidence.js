// Read-only Shopify Ajax cart observations, outside the measured reply window.
// The current shopping scripts request one add. A delta alone cannot prove
// that the agent selected the intended recommendation or completed checkout.
export function asksForAdd(q) {
  return /\badd\b[^?!\n]{0,180}\b(?:cart|bag|basket)\b/i.test(q)
    && !/\b(?:don't|don’t|do not|never|without|how (?:can|do) I|just calculate)\b/i.test(q);
}

export async function readCart(page) {
  try {
    return await page.evaluate(async () => {
      const root = window.Shopify?.routes?.root;
      if (typeof root !== "string" || !root.endsWith("/") || !root.startsWith("/")) return null;
      const url = new URL(root + "cart.js", location.origin);
      if (url.origin !== location.origin) return null;
      const res = await fetch(url, {
        method: "GET", credentials: "same-origin", mode: "same-origin", redirect: "error",
        cache: "no-store", signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return null;
      const cart = await res.json();
      if (!Array.isArray(cart?.items) || !Number.isSafeInteger(cart.item_count)) return null;
      const counts = {};
      let total = 0;
      for (const { variant_id: id, quantity } of cart.items) {
        if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
        counts[id] = (counts[id] || 0) + quantity;
        total += quantity;
      }
      return total === cart.item_count ? { origin: url.origin, counts } : null;
    });
  } catch { return null; } // navigation, timeout or inaccessible cart
}

export function compareCart(before, after) {
  if (!before || !after || before.origin !== after.origin) return { status: "unknown" };
  const ids = new Set([...Object.keys(before.counts), ...Object.keys(after.counts)]);
  const changes = [...ids].map(variant => ({
    variant, before: before.counts[variant] || 0, after: after.counts[variant] || 0,
  })).filter(row => row.before !== row.after);
  if (!changes.length) return { status: "unchanged" };
  const one = changes.length === 1 && changes[0].after - changes[0].before === 1;
  return { status: one ? "one-unit-increase" : "other-change", changes };
}

export async function observeAdd(page, before) {
  if (!before) return { status: "unknown" };
  let result = compareCart(before, await readCart(page));
  if (result.status === "unchanged") {
    // Allow a delayed widget write once. Never repeat the shopper action.
    await new Promise(resolve => setTimeout(resolve, 750));
    result = compareCart(before, await readCart(page));
  }
  return result;
}

// Keep variant IDs, origin, cookies and cart tokens out of the blind packet.
export function blindCart(evidence) {
  if (!evidence) return {};
  const allowed = ["one-unit-increase", "other-change", "unchanged"];
  return { cartObservation: allowed.includes(evidence.status) ? evidence.status : "unknown" };
}
