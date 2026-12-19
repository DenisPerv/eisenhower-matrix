// The plan-hash cases of test/fixtures/plan-hash-cases.json as the SQL rows db/930 embeds between "-- cases:start" and
// "-- cases:end" (HomeOS harness wave 4, W4-2). test/person-approval.test.js fails when the embedded rows and the file differ.
//   node tools/plan-hash-cases-sql.mjs        prints the block
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lit = (s) => "E'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + "'";

export function casesBlock(fixture) {
  const rows = fixture.cases.map((c) => `      (${lit(c.name)}, ${lit(c.body)}, ${lit(c.plan_text)}, '${c.hl}')`);
  return `-- cases:start\n    values\n${rows.join(",\n")}\n    -- cases:end`;
}

export const fixturePath = fileURLToPath(new URL("../test/fixtures/plan-hash-cases.json", import.meta.url));

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write(casesBlock(JSON.parse(readFileSync(fixturePath, "utf8"))) + "\n");
}
