import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../missions.js";
import { buildBoards, observe } from "../shadow-board.js";

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const scoreFile = path.join(ROOT, "eval-scores.json");
const scores = fs.existsSync(scoreFile) ? read(scoreFile) : {};
const results = path.join(ROOT, "results");
const dates = fs.readdirSync(results).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
if (!dates.length) throw Error("No shadow dates");
const rows = [];
for (const date of dates) {
  const dir = path.join(results, date, "conv");
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".json"))) {
    const conv = read(path.join(dir, file));
    if (conv.date !== date) throw Error("Shadow capture date mismatch");
    rows.push(observe(conv, scores[date + "/" + file]));
  }
}
if (!rows.length) throw Error("No shadow captures");
const board = buildBoards(rows, dates.at(-1));
const out = path.join(ROOT, "comparison.json");
fs.writeFileSync(out + ".tmp", JSON.stringify(board, null, 2) + "\n");
fs.renameSync(out + ".tmp", out);
console.log("Private comparison written to", out);
