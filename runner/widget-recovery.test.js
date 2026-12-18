import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { WIDGETS, readTranscript } from "./vendors.js";

let chromium;
try { ({ chromium } = await import("playwright")); }
catch (e) { if (e.code !== "ERR_MODULE_NOT_FOUND") throw e; }
const bundled = chromium && existsSync(chromium.executablePath());
const chrome = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/opt/google/chrome/chrome"].some(existsSync);
const skip = !chromium || (!bundled && !chrome) ? "requires Playwright and a locally installed browser" : false;

async function fixture(t, routes) {
  const b = await chromium.launch({ headless: true, ...(bundled ? {} : { channel: "chrome" }) });
  t.after(() => b.close());
  const page = await b.newPage();
  await page.route("**/*", route => {
    const body = routes[route.request().url()];
    return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
  });
  return page;
}

const conversation = `
  <div id="reply">Welcome</div>
  <textarea hidden></textarea>
  <textarea id="chat" placeholder="Message"></textarea>
  <script>
    document.querySelector('#chat').onkeydown = e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      document.querySelector('#reply').textContent = 'Reply to ' + e.target.value;
      e.target.value = '';
    };
  </script>`;

for (const nested of [true, false]) {
  test("Ada reads and sends in the " + (nested ? "nested messaging app" : "legacy chat frame"), { skip }, async t => {
    const app = "https://static.ada.support/messaging/abc/app/index.html?lang=en";
    const core = "https://static.ada.support/messaging/abc/sdk/core.html";
    const storage = "https://store.ada.support/api/messaging/storage";
    const p = await fixture(t, {
      [app]: conversation,
      [storage]: '<textarea></textarea><p>Unrelated storage</p>',
      [core]: nested ? `<iframe src="${storage}"></iframe><iframe src="${app}"></iframe>` : conversation,
    });
    await p.setContent(`<textarea></textarea><script>window.adaEmbed = {open(){}}</script>
      <iframe id="ada-button-frame" src="${storage}"></iframe>
      <iframe id="ada-chat-frame" src="${core}"></iframe>`);
    const w = WIDGETS.ada;
    await w.open(p);
    assert.equal((await readTranscript(p, w.scope)).text.trim(), "Welcome");
    await w.send(p, "test question");
    assert.equal((await readTranscript(p, w.scope)).text.trim(), "Reply to test question");
    assert.equal(await p.locator("textarea").inputValue(), "");
    assert.equal(await p.frameLocator("#ada-button-frame").locator("textarea").inputValue(), "");
  });
}

test("Siena launches before waiting for a lazy frame and ignores the search bar", { skip }, async t => {
  const chat = "https://chat.siena.cx/dist/index.html";
  const search = "https://chat.siena.cx/dist/search-bar.html";
  const p = await fixture(t, { [chat]: conversation, [search]: "<textarea></textarea><p>Search catalog</p>" });
  await p.setContent(`<iframe src="${search}"></iframe>
    <script>window.SienaLaunchChat = () => {
      if (document.getElementById("SIENA_CHAT_IFRAME")) return;
      const frame = document.createElement('iframe');
      frame.id = "SIENA_CHAT_IFRAME";
      frame.loading = "lazy";
      frame.dataset.src = "${chat}";
      document.body.append(frame);
    }</script>`);
  const w = WIDGETS.siena;
  await w.open(p);
  await w.send(p, "test question");
  assert.equal((await readTranscript(p, w.scope)).text.trim(), "Reply to test question");
  assert.equal(await p.frame({ url: search }).locator("textarea").inputValue(), "");
});

test("Sierra retries a document replacement while opening, before any send", async () => {
  let calls = 0;
  const page = {
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    locator() { return { first() { return this; }, isVisible: async () => false }; },
    async evaluate(fn, selector) {
      if (!selector) return;
      if (++calls === 1) throw Error("Execution context was destroyed, most likely because of a navigation");
      return true;
    },
  };
  await WIDGETS.sierra.open(page);
  assert.equal(calls, 2);
});

test("Yuma opens a custom storefront button and keeps the conversation in its own frame", { skip }, async t => {
  const app = "https://app.yuma.ai/w/native";
  const p = await fixture(t, { [app]: '<main style="display:none">' + conversation +
    '</main><script>window.onmessage=()=>document.querySelector("main").style.display="block"</script>' });
  await p.setContent(`<textarea></textarea><iframe src="${app}"></iframe>
    <button id="yuma-custom-btn" onclick="frames[0].postMessage('open','*')">Ouvrir le chat</button>`);
  const w = WIDGETS.yuma;
  await w.open(p);
  await w.send(p, "test question");
  assert.equal((await readTranscript(p, w.scope)).text.trim(), "Reply to test question");
  assert.equal(await p.locator("textarea").inputValue(), "");
});
