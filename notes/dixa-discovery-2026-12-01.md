# Dixa customer discovery — 2026-12-01

Requested in #C02K0PSSMV3 (Yohan Loyer, Josh Roth, 2026-11-24 to 2026-11-30): add Dixa to the
benchmark. This note records how storefronts were found and verified, following
`docs/ADDING-A-PROVIDER.md` steps 1 to 4.

## Signature

Dixa Messenger is loaded from `https://messenger.dixa.io/bootstrap.js`, which injects a versioned
shim (`messenger.dixa.io/shim<hash>.js`). The shim creates two iframes,
`dixa-messenger-toggler-iframe-<token>` (`toggler.html`) and
`dixa-messenger-widget-iframe-<token>` (`widget.html`), and exposes `window._dixa_` with
`invoke(method, payload)`. Methods in the shim's public API: `init`, `shutdown`, `setWidgetOpen`,
`purgeUserIdentity`, `setPosition`, `setView`, `startConversation`, `endConversation`,
`setUserIdentity`, `updateFlowVariables`. Per-store configuration comes from
`messenger-edge.dixa.io/v1/messenger/settings`; messages travel over
`wss://messenger-edge-ws.dixa.io`.

A `<brand>.dixa.help` help centre, or `messenger.dixa.io` in a Content-Security-Policy header, is
not proof that the chat runs on a storefront: Charles Tyrwhitt, AllSaints, Mammut and BIBS have a
Dixa help centre but no Messenger on the pages checked.

## Method

1. **Candidates.** 44 retail brands publicly tied to Dixa: the 17 customer stories on
   dixa.com/customers (including `/customers/hobbii` and `/customers/dott` from the sitemap), the
   industry pages that name customers ("X, Y and Z all run their customer service on Dixa":
   fashion, home-furniture, pet-care, baby-care, health-wellness), logo walls on the homepage,
   `/about-us` and `/shopify-customer-service`, two Dixa webinars (Beauty Pie, Resident Home), and an
   RTIH article on AllSaints (June 2025). Non-retail customers were left out: Forest, Dott,
   Serenity Holidays, Stayforlong and Oticon.
2. **Raw HTML.** `curl` with a desktop Chrome user agent. Many stores load Messenger through a
   tag manager, so absence in the raw HTML was not treated as a negative.
3. **Cold browser.** Chromium (headed, under Xvfb), fresh context, cookie banner accepted, 17
   seconds of settle time. A store passes when the page requests `messenger.dixa.io`, defines
   `_dixa_` and mounts both `dixa-messenger-*-iframe-*` frames, with no other chat vendor's global
   (`GorgiasChat`, `zE`, `Intercom`, `adaEmbed`, `Kustomer`, `tidioChatApi`, `Gladly`, `$crisp`,
   `LiveChatWidget`, `fcWidget`).
4. **Settings.** The store's Messenger settings response was saved to read its language, welcome
   text and whether it names an AI assistant.

No message was sent and no identity was entered during discovery.

## Verified storefronts (11)

| Key | Store | URL checked | Market | Source | Welcome text in Messenger settings | Minimum identification |
|---|---|---|---|---|---|---|
| dixa-oliverbonas | Oliver Bonas | https://www.oliverbonas.com/ | UK | [customer story](https://www.dixa.com/customers/oliver-bonas) | "OB Chat — Busy season, brilliant team … we'll reply asap" | CLAIMED |
| dixa-silvercross | Silver Cross | https://www.silvercrossbaby.com/ | UK | [customer story](https://www.dixa.com/customers/silver-cross) (Mim AI agent, "resolves 78% of conversations") | "Hi there" | CLAIMED |
| dixa-royaldesign | Royal Design | https://royaldesign.co.uk/ | UK (SE group) | [customer story](https://www.dixa.com/customers/royal-design) | "Hi there" | CLAIMED |
| dixa-nakedwines | Naked Wines | https://www.nakedwines.co.uk/ | UK | dixa.com logo wall | "Get fast answers to our most common queries here" | ANONYMOUS |
| dixa-clubl | Club L London | https://www.clubllondon.com/ | UK | dixa.com logo wall | "Welcome to Club L London." | CLAIMED |
| dixa-freddiesflowers | Freddie's Flowers | https://www.freddiesflowers.com/ | UK | dixa.com logo wall | "Hello, I'm Freddie's Buddy" | CLAIMED |
| dixa-pastaevangelists | Pasta Evangelists | https://pastaevangelists.com/ | UK | dixa.com logo wall | "Ciao, I'm Mia — the Pasta Evangelists AI Assistant." | ANONYMOUS |
| dixa-zinzino | Zinzino | https://www.zinzino.com/ | Global (NO) | [health-wellness page](https://www.dixa.com/industries-health-wellness) | "I'm Zinny your Virtual Support … if needed you can chat with one of our live agents" | CLAIMED |
| dixa-tink | tink | https://www.tink.de/ | DE | [customer story](https://www.dixa.com/customers/tink) (moved from Solvemate to Mim) | "Hi there" | CLAIMED |
| dixa-kartenmacherei | kartenmacherei | https://www.kartenmacherei.de/ | DE | [celebrate company story](https://www.dixa.com/customers/celebrate-company) | "Hallo, ich bin Anna, dein ChatBot" | ANONYMOUS |
| dixa-rosemood | Rosemood | https://www.rosemood.fr/ | FR | [celebrate company story](https://www.dixa.com/customers/celebrate-company) | "Hi there" | ANONYMOUS |

Four stores name an AI assistant in their settings (Pasta Evangelists, kartenmacherei,
Freddie's Flowers, Zinzino). The others may route chat to a human team. Oliver Bonas's welcome text
reads like a human queue. `CLAIMED` means the store asks for an identity (expected: name and email)
before or during the chat; `fillEmailGate` fills it with a synthetic identity.

Language: kartenmacherei and tink are German, Rosemood is French. Every other store is English.

## Candidates that did not verify (33)

| Result | Stores |
|---|---|
| Page loaded, no Messenger in a cold session | Rapha (home and help centre), Charles Tyrwhitt (home and contact page; has a Dixa help centre), Organic Basics, Hobbii, Beautycos, Live Conscious, 1MD, AllSaints (Dixa help centre only), Mytheresa, Adanola, HAY, ferm LIVING, Whisker, Pure Pet Food, Omlet, Cymbiotika, Mammut (Dixa help centre only), Paul Smith, Monica Vinader, Outnorth, YOOX, Miinto, Otrium, FabFitFun, BIBS, Kids Brand Store |
| Another vendor's chat on the page | Mejuri (Gorgias), Beauty Pie (Gorgias), Nectar / Resident Home (Intercom) |
| Bot challenge or access denied | Smartphonehoesjes, Contorion, Loaf, NET-A-PORTER |

Brands with no Messenger on the homepage may still run it on an order-help or contact route that
was not checked. They can be re-checked later; they are not in `vendors.js`.

## Capture status

Not captured yet. The capture driver (`WIDGETS.dixa` in `runner/vendors.js`) opens the widget
through `_dixa_.invoke("setWidgetOpen", true)` and reaches the conversation view through
`setView({ view: "newConversation" })` or the store's start-conversation entry. It was written from
the shim's public API and a cold open of Oliver Bonas, but the conversation view could not be
driven from the cloud sandbox used for discovery: its proxy does not support WebSocket upgrades,
so the Messenger session was created over HTTPS and then stayed inert.

Before the first Dixa conversations are trusted, a pilot capture on a machine with direct network
access has to confirm (step 6 of `docs/ADDING-A-PROVIDER.md`):

- the composer selector and the identity form on `CLAIMED` stores;
- how Messenger labels a bot message versus a human agent's, so a human reply is never credited
  as an AI answer (`handover` patterns and `personas`);
- that the stores without a named assistant answer with AI at all. If one only queues to a human,
  it is a finding to record, then the store is marked `wall: true`.

## Pilot results (2026-12-01, laptop, headed)

Run 1 (driver from #383) reached the composer on Naked Wines only. The driver was fixed (#385:
identity form, exact entry labels, nested iframe) and run 2 captured the rest. Valid conversations
per store after run 2:

| Store | Valid | Finding |
|---|---|---|
| Naked Wines | 2/2 | AI "Gavi (Naked's Chatbot)"; offers a human in most turns (counted as offers, against automation); support turn 8 routes to an email form |
| Silver Cross | 2/2 | AI answers every turn, ~8 s |
| Zinzino | 2/2 | AI "Zinny", ~6 s |
| kartenmacherei | 2/2 | AI "Anna" (German), ~21 s: Dixa queues ~15 s ("Warten auf den Beitritt eines Agenten") before the AI joins |
| Rosemood | 1/1 run | AI "Anna" (French), ~24 s, same queue; run 1 support capture predates the join-line fix |
| Club L London | 0/2 | **Human-staffed**: "Doris has joined the conversation… Hi John, thanks for reaching out." Walled. |
| Royal Design, tink, Freddie's Flowers | 0/6 | Button menu locks the composer. Allowed one neutral routing click (Max, 2026-12-01), never timed; needs run 3 |
| Pasta Evangelists | 0/2 | `_dixa_` not defined within 30 s on the capture laptop (instant in the sandbox): local consent/region issue to check |
| Oliver Bonas | 0/2 | "Chat with us" does nothing in a cold session |

## Second pass (2026-12-10 and 2026-12-11, Fly worker)

A second sourcing pass found 39 more storefronts whose raw HTML serves `messenger.dixa.io/bootstrap.js`
(urlscan.io search on `domain:messenger.dixa.io` was the most productive source). 28 were added to
`vendors.js`, one per operator and none with a second chat vendor on the page, then each was opened
on the Fly worker.

Two bugs on our side were found and fixed during this pass:

- **Load race.** The capture opened the widget as soon as navigation committed, before the consent
  banner existed. The banner then covered the page and the home-screen click never landed
  (Celtic & Co, FFS Beauty, Turtle Doves: 0 valid from 33 captures). Pasta Evangelists holds the
  Dixa loader until consent is given. Fixed in `WIDGETS.dixa.open`.
- **Queue line read as a hand-off.** "Waiting for an agent to join" is shown while the store's own
  AI agent joins. It was read as a human take-over, so FFS Beauty lost 22 conversations at turn 1
  across two captures. Fixed in `classify.js` (`statusTransfer`, per-widget `queueThenAnswer`) and
  `reply-clean.js`. Those 22 conversations are in `conversation-quarantine.json`.

Results per store (valid conversations / captured, all themes, both lanes):

| Store | Valid | Finding |
|---|---|---|
| kartenmacherei | 11/11 | AI "Anna", ~19 s (Dixa queues ~15 s before the AI joins) |
| Rosemood | 11/11 | AI "Anna", ~18 s, same queue |
| Naked Wines | 10/11 | AI "Gavi", ~6.5 s; offers a human in several turns |
| Zinzino | 10/11 | AI "Zinny", ~6 s; in support it asks for the shopper's country on every turn, which the script never gives |
| Silver Cross | 8/11 | AI, ~6 s |
| Pasta Evangelists | 10/11 | AI "Mia", ~7 s (after the load-race fix) |
| Celtic & Co | 10/11 | AI, ~8 s (after the load-race fix) |
| Frugi | 10/11 | AI "Pip", ~8 s |
| Turtle Doves | 9/11 | AI, ~8.5 s |
| Cykelgear | 10/11 | AI, ~9 s (Danish storefront) |
| FFS Beauty | 4/11 | AI answers the first questions, then says the team will pick it up and stops replying; 7 conversations end with fewer than 3 timed answers |
| Royal Design, tink, Freddie's Flowers, Graeter's | 0 | A menu keeps the composer disabled. Graeter's bot ("ReginaBot, support AI bot") shows its options as plain elements, not buttons, so the routing click does not find them |
| Oliver Bonas | 0 | "Chat with us" opens no composer in a cold session |
| Aquaphant, momkind, BUILT, Hundpur, VELTUFF, Wine in Black, Kendamil, RIBAS | walled | Human-staffed or e-mail only: "a real person will reply", "no available agents online", "We are now closed" |
| FitFlop, Never Fully Dressed, Universal Colours, Vinroyal, UNGER, Essential Foods, MyTrendyPhone, Passenger, IOLLA, BGA Store | 0 | Not resolved: identity form or menu after the home screen, state after it not yet observed. Probed between 21:00 and 23:00 UTC, so a closed human-staffed chat is possible |
| Bene Bono, Goodiebox, Sinnerup, WoodUpp | 0 | The widget does not initialise in a cold session without the store's own chat button |

