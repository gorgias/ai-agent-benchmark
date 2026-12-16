// Plan only. Keep the cohort fixed across formats, without selecting on score.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { STORES } from "../vendors.js";
import { VERSION, shadowThemes } from "../missions.js";

const board = JSON.parse(fs.readFileSync(new URL("../../board.json", import.meta.url), "utf8"));
const lanes = ["shopping", "support"];
const order = key => createHash("sha256").update(VERSION + "/" + key).digest("hex");
const cohort = [];
for (const { vendor } of board.overall) {
  const measured = new Set(board.stores.filter(s => s.vendor === vendor &&
    lanes.every(lane => s[lane]?.judged_conversations > 0)).map(s => s.store));
  const candidates = STORES.filter(s => s.vendor === vendor && s.url && !s.stateFile &&
    measured.has(s.store) && s.ecommerce !== false && lanes.every(lane => !s.modes || s.modes.includes(lane)));
  const seen = new Set();
  for (const store of candidates.sort((a, b) => order(a.key).localeCompare(order(b.key)))) {
    const site = new URL(store.url).hostname.replace(/^www\./, "");
    if (seen.has(site)) continue;
    seen.add(site);
    cohort.push({ vendor, key: store.key });
    if (seen.size === 3) break;
  }
  if (seen.size < 3) throw Error("Insufficient measured stores for " + vendor);
}
const tasks = cohort.flatMap(({key}) => [0, 1].flatMap(variant => lanes.flatMap(mode =>
  shadowThemes(mode, true, variant).map(theme => ({ key, variant, mode, theme: theme.key })))));
console.log(JSON.stringify({ version: VERSION, source: board.data_through, vendors: board.overall.length,
  stores: cohort.length, captures: tasks.length, cohort, tasks }, null, 2));
