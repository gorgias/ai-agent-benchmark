# Adding a new provider

How to bring a new AI chat vendor into the benchmark: what you need to collect before any code
changes, how to make the capture driver work on the vendor's widget, and when the vendor has
enough qualified conversations to be ranked.

A provider is only as credible as its evidence. Every rule below applies the same way to every
vendor, Gorgias included. A vendor that cannot be measured is documented as such, never estimated.

Commands run from `runner/` unless noted. The last provider added end to end was Minimal AI
(PR #366). Its discovery note, `notes/gominimal-customer-discovery-2026-10-22.md`, is the model
for the store inventory described in step 1.

---

## What the requester must provide

Whoever asks for a new provider (a teammate, a PM, or someone requesting a store through the
public `request_store` endpoint) needs to hand over the following. Without it, the provider
cannot be added.

| # | Requirement | Why |
|---|---|---|
| 1 | **Provider name**, as it should appear on the board, and its website | One label across `vendors.js`, `provider-detect.js` and the report |
| 2 | **How the vendor is deployed on a storefront**: its own chat widget, or an AI layer behind another helpdesk's widget (as with Yuma behind Gorgias or Zendesk) | We can only credit a vendor for a widget we can prove it operates. A layer we cannot attribute client-side cannot be captured as that vendor |
| 3 | **A list of at least 10 candidate storefronts**, aiming for at least 3 per lane (ideally 5 or more) that pass the store requirements below | Many candidates fail verification: the brand churned, the widget loads only on a help page, or it is a contact form with no AI. Ranking needs 15 judged conversations per lane, and the confidence interval is computed per storefront, so one store is never enough |
| 4 | **Where each store came from**: vendor case study, customer list, web search, Cortex, or a request | Recorded in the discovery note so anyone can re-check the attribution |
| 5 | **The on-page signature**: a script URL, an iframe id or URL, a DOM id, or a `window` global that only this vendor ships | Used to verify each store, and registered in `provider-detect.js` so every capture is checked against the live page |

### Store requirements

Each storefront must meet all of these. A store that fails any of them is left out and the reason
is written down.

- **Live production e-commerce store.** No demos, staging sites, sandboxes or vendor test pages.
  SaaS, fintech and service businesses are out of scope (`ecommerce: false` rows are dropped from
  both lanes by `gen.js`).
- **Publicly reachable while logged out**, from a fresh incognito browser with no cookies.
- **The vendor's own signature is in the raw served HTML.** Check it with `curl` and a desktop
  user agent (step 1). A customer logo or a case study is not proof that the public widget is
  operated by the vendor.
- **The widget that answers is the vendor's.** If the page also loads another chat vendor, the
  driver must target the vendor's own frame specifically (Minimal AI and Gorgias coexist on
  Dreaver and Cloudpillo, for example).
- **The AI answers typed free text.** Quick-reply chips are never clicked, because chips can serve
  cached replies that fake latency and automation.
- **Any pre-chat form accepts a synthetic identity.** Name and email gates are filled from
  `shopper-identity.js`. Real personal data is never used, and a store that requires a real
  account, order or phone verification to open the chat is not usable.
- **Locale is known.** Set `locale` on the store entry (for example `de-DE`), so the browser
  context matches the market.

---

## Step 1 — Verify each store's attribution

For every candidate store, fetch the served HTML and look for the signature:

```bash
curl -sL -A "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" \
  https://store.example/ | grep -oiE 'cdn\.vendor\.ai[^"]*|vendor-widget-frame[^"]*' | sort -u
```

Use `curl`, not a fetch tool that converts pages to Markdown: those strip the async loaders that
chat widgets depend on. Some widgets only mount after a consent banner or a routing script runs.
In that case, confirm the widget in an ordinary browser session and write down what you observed.

Record the result for every store, included or not, in
`notes/<vendor>-discovery-<YYYY-MM-DD>.md`: the URL checked, the signature found, the date, and
why each store is in or out. Then add a section for the vendor to `docs/VENDORS.md` (widget type,
transport, how to open and drive it, quirks) once you have driven it.

## Step 2 — Register the provider signature

Add the vendor to `PROVIDER_SIGNATURES` in `runner/provider-detect.js`:

```js
"New Vendor": { scripts: [/cdn\.newvendor\.ai\/widget/i], ids: [/^newvendor-frame/i], globals: ["NewVendorChat"] },
```

- Match only the **chat** surface. A signature that also matches a vendor's email pixel or
  search bundle produces false attributions (see the Klaviyo note in that file).
- Add a test in `runner/provider-detect.test.js` proving the signature is detected, and that it
  does not out-rank another vendor on a page where both load.

At capture time `run.js` stamps every conversation with the detected providers. A conversation
whose page shows another chat vendor but not this one is marked `provider_mismatch` and dropped
from every aggregate. `provider_ambiguous` flags a page where another vendor out-ranks this one;
those conversations need a manual check of which widget answered.

## Step 3 — Write or reuse a widget driver

Drivers live in `WIDGETS` in `runner/vendors.js`. Start from the generic helpers, and only write
a dedicated driver once a probe shows the generic one fails:

```js
newvendor: {
  scope: { kind: "frame", match: "newvendor-widget-frame" },   // where the transcript is read
  async open(page) { await genericOpenChat(page); },
  async send(page, text) { await genericSendChat(page, text); },
},
```

What a dedicated driver usually needs (the `minimal` and `gorgias` entries are good references):

| Field | Purpose |
|---|---|
| `scope` | Where the transcript lives: `kind: "frame"` with a `match` on the iframe name or URL, or a shadow-root or page selector. Optional `transcriptSelector`, `omitSelector` (buttons, CSAT prompts), `generatingSelector` (typing indicator, so a "thinking…" state never ends the turn) and `includeLinks` |
| `open(page)` | Dismiss consent banners, wait for the widget, open the composer. Fail loudly if the vendor's own frame is missing; never fall back to another vendor's widget |
| `send(page, text)` | Type into the vendor's composer and submit. Never fill an escalation or contact form by accident |
| `handover` | Regexes for this widget's hand-off-to-human messages, in every language it answers in. Read the "Transfer vs offer" section of `docs/METHODOLOGY.md` first |
| `scope.unavailablePattern` | The widget's "AI unavailable" message. Those turns are marked `widget_unavailable` and kept out of scoring rather than counted as failures |
| store `personas` | Bot names the AI signs with (for example "Willow"), so they are not read as a human taking over |
| store `modeUrl` | A different landing page per lane, when the vendor answers shopping on a product page and support on a help-center domain |

Add a fixture test for the driver when it has non-trivial logic (see
`runner/minimal-widget.test.js`).

## Step 4 — Add the stores

Add one row per verified store to `STORES` in `runner/vendors.js`:

```js
{ key: "newvendor-acme", vendor: "New Vendor", store: "Acme", url: "https://acme.com/",
  widget: "newvendor", locale: "en-US", candidate: true },
```

- `key` is `<vendor-prefix>-<store>`, unique, lower case.
- Keep `candidate: true` until the store has produced a valid conversation (step 6). Remove it
  then.
- Leave a short comment with the verification date and source.

## Step 5 — Probe the widget

Before spending capture budget, open one store with the runner's exact browser context and send
a single message:

```bash
node tools/probe-generic.mjs newvendor-acme "Hi! Do you ship to the US and how long does delivery take?"
```

It prints the frames, inputs, buttons and transcript at each stage and writes nothing to
`results/`. Iterate on the driver until the probe shows your message sent and the AI's reply read
from the right frame.

## Step 6 — Pilot capture and check the conversations are usable

Run a small capture on one or two stores. Only one headed driver may run at a time, so check
first:

```bash
pgrep -fl "node run.js"     # must print nothing
RUN_DATE=$(date +%F) BENCHMARK_CAPTURE_ORIGIN=claude TURN_TIMEOUT_MS=60000 \
  node run.js --headed --store newvendor-acme --max-conversations 2
```

Use `--headed` (with `xvfb-run -a` on a machine without a display): many widgets block plain
headless browsers. Never kill a capture with `pkill` or SIGKILL; it corrupts the conversation in
flight.

Then open the files in `results/<date>/conv/newvendor-acme-*.json` and check, for each one:

- [ ] `turns[].replyText` holds the AI's actual answers, not widget chrome, greetings or your own
      message echoed back
- [ ] at least 3 AI turns have a `complete_ms` (time to the complete answer)
- [ ] `provider_mismatch` is not set, and `detected_provider` is the new vendor
      (`provider_detected` lists every vendor found on the page)
- [ ] a real hand-off to a human is recorded as `handover`, and an offer of a human is not
- [ ] no `widget_unavailable`, `gate_blocked` or connectivity failure on a store that is
      actually working

Then get the failure breakdown per store and per widget:

```bash
SINCE=$(date +%F) node tools/capture-yield.mjs     # why captures were unusable, by cause
DAYS=7 node tools/driver-health.mjs                 # yield per widget and store
```

`capture-yield.mjs` maps each unusable capture to a fix: `no_text` is a scope or mount problem,
`untimed_text` is a completion-detection problem, `locked` is a composer the driver could not use,
`killed_transfer` is a genuine hand-off (a real finding, not a bug). The troubleshooting table at
the end of `docs/RUNBOOK.md` lists the usual causes when every turn comes back without timing.

### What counts as a qualified conversation

A captured conversation counts toward the vendor's scores only if all of these hold:

1. **Valid**: at least 3 AI turns timed to a complete answer (`convoValidity` in `classify.js`)
2. Not `gate_blocked` (a login wall the cold harness cannot pass)
3. Not a connectivity failure (the widget went offline mid-session)
4. Not `provider_mismatch` (a different vendor's widget served the page)
5. Not `widget_unavailable` (the vendor's own "AI unavailable" state)
6. Not listed in `conversation-quarantine.json`
7. **Judged**: it has an entry in `eval-scores.json` (step 8)

An engaged conversation that ends early on a hand-off or deflection is not valid for latency,
but it **still counts against automation**. Early failures are never hidden.

### When a vendor cannot be captured

If a store produces nothing usable over repeated attempts and the probe shows the driver is
working (a CAPTCHA, a human-only front door, an AI that never answers cold), set `wall: true` on
the store so the balancer skips it, and write down what you saw. If the vendor's native
"unavailable" state is all you get, add a `CURATED` entry in `gen.js` explaining it (see the
Minimal AI entries). That is a valid finding about the vendor and goes in the report; it is not
replaced with an estimate.

## Step 7 — Full capture

Once the pilot is clean, capture all 5 themes in both lanes for every store:

```bash
RUN_DATE=$(date +%F) BENCHMARK_CAPTURE_ORIGIN=claude TURN_TIMEOUT_MS=60000 \
  node run.js --headed --concurrency 2 --store newvendor-acme newvendor-beta newvendor-gamma
```

To bring an under-represented vendor up to the field, use the balancer:
`INCLUDE="New Vendor" TARGET=40 BUDGET=30 node tools/balance.mjs` (`--dry` previews the order).

## Step 8 — Judge, merge, audit

Follow `AGENTS.md` §3b. In short:

```bash
node eval-pack.js .eval-wip/batches 12            # blind batches of unscored valid conversations
# judge each batch against eval-rubric.md → .eval-wip/scored/scored-NNN.json
cp .eval-wip/batches/map-*.json .eval-wip/scored/
node eval-merge.js .eval-wip/scored
node eval-audit.js pack .eval-wip/audit 30        # then judge and merge the audit (trusted at ≥90%)
```

Batches are anonymized; the judge never sees the vendor or the store name.

## Step 9 — Bake, verify, publish

1. Add the vendor's colour to `PALETTE` in `runner/gen.js`. Only add a `DELIVERY_OVERRIDE` entry
   (streaming or atomic) if you have watched the widget deliver answers yourself.
2. Bake and verify:
   ```bash
   node gen.js
   node verify-data.js      # must pass
   node --test              # unit tests, including your provider-detect and driver tests
   ```
3. Check the vendor shows up in `report.html` (coverage and Conversations tab) and, once it is
   eligible, in the `takeaways.html` scoreboard.
4. Open a PR with the driver, the store rows, the signature, the tests, the discovery note, the
   `docs/VENDORS.md` section and the captured conversations, then publish as described in
   `AGENTS.md` §3c.

## Step 10 — Keep the store list growing

The nightly sourcing service (`server/source-merchants.mjs`) proposes new storefronts per vendor
and only accepts one after a real cold browser visit shows the vendor's widget host loading and
its launcher or composer mounting. To include the new vendor:

1. Add it to `WIDGET_OF` (vendor name → widget key) and `VERIFY` (`host` regex and `mount`
   selector) in `server/source-merchants.mjs`.
2. Seed known candidate URLs under the vendor's name in `server/candidates.json`.
3. Check them without writing anything:
   `RESEARCH_VENDORS_PER_RUN=0 node server/source-merchants.mjs --dry`

A store the service accepts still has to pass steps 5 and 6 before its conversations are trusted.

### Add the vendor to the nightly capture

The nightly run only captures the vendors named in the `INCLUDE` default of `server/capture.sh`.
Add the vendor's name there, spelled exactly as in `vendors.js`. Without it the stores sit in
`vendors.js` and the nightly run never opens them, so the vendor never reaches the 15
conversations per lane it needs to be ranked.

---

## When the vendor appears on the board

| Stage | Condition |
|---|---|
| Listed as pending | Store rows exist but no conversation was captured |
| Shown in the report | At least one engaged conversation was captured |
| **Ranked in a lane** | **At least 15 conversations in that lane within the trailing 120-day window, with a judged quality score** (`MIN_RANK_CONVS` in `gen.js`, `RANK_WINDOW_DAYS` in `ranking-window.js`) |
| Ranked overall | Ranked in both lanes |

Below 15, the vendor is still shown in the provider profiles as "insufficient sample", not
ranked head to head. The confidence interval on the composite treats each **storefront** as one
observation, so 15 conversations from one store give a much wider interval than 15 spread across
three to five stores. Lane weights are in `runner/lane-weights.js`.

## Readiness checklist

- [ ] Provider name, deployment model and on-page signature documented
- [ ] At least 3 verified storefronts per lane, each with a source and a check date in
      `notes/<vendor>-discovery-<date>.md`
- [ ] Signature added to `provider-detect.js`, with a test
- [ ] Driver in `WIDGETS` passes `tools/probe-generic.mjs` on every store
- [ ] Pilot conversations checked by hand: real answers, at least 3 timed turns, correct
      attribution, hand-offs recorded correctly
- [ ] `capture-yield.mjs` shows no driver-side failure left to fix
- [ ] Full capture: 5 themes × 2 lanes per working store; unworkable stores marked `wall: true`
      or explained in `CURATED`
- [ ] Every valid conversation judged blind and merged; audit at 90% agreement or above
- [ ] Vendor colour in `PALETTE`; `verify-data.js` and `node --test` pass
- [ ] `docs/VENDORS.md` section added
- [ ] Vendor added to the nightly `INCLUDE` list in `server/capture.sh`
- [ ] PR opened and the site redeployed
