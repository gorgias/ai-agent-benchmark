// scores-io.js — the ONE serializer for eval-scores.json. Every writer must use it.
//
// Format: a normal JSON object, ONE CONVERSATION PER LINE:
//
//   {
//    "2026-07-01/ada-loop-shopping-beginner.json": {"v":2,"mode":"shopping",…},
//    "2026-07-01/ada-loop-shopping-gift.json": {"v":2,…}
//   }
//
// WHY (2026-12-10). The file used to be written with JSON.stringify(all, null, 1): one line per
// FIELD, ~6.1 kB per conversation. At 16,243 conversations that was 94.4 MiB, growing ~1.2 MB a
// night, and GitHub rejects any push that contains a file of 100 MiB or more. Landing five missed
// nights put it at 100.24 MiB — unpushable — and the nightly publish would have hit the same wall
// on its own within a week. One conversation per line is ~4.2 kB each (69 MiB for 17,254), and it
// keeps what the indented form was good for: a night's scores are a pure insertion of ~200 lines,
// so git diffs and merges stay line-based and reviewable. Readers are unaffected (JSON.parse).
//
// This buys time, it does not remove the limit: verify-data.js warns when the file passes 90 MiB.
// The durable fix is to shard the scores by run date.
export function serializeScores(all) {
  const keys = Object.keys(all);
  if (!keys.length) return "{}\n";
  return "{\n" + keys.map((k) => ` ${JSON.stringify(k)}: ${JSON.stringify(all[k])}`).join(",\n") + "\n}\n";
}
