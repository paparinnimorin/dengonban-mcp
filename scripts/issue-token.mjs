import { randomBytes, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    name: { type: "string" },
    out: { type: "string" },
  },
});
if (!process.stdout.isTTY || process.env.CI)
  throw new Error("利用者の端末でのみ実行できます（CI・リダイレクト禁止）。");
if (!values.agent || !/^[a-z0-9_-]{1,64}$/.test(values.agent))
  throw new Error("--agent にエージェントIDを指定してください。");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
const now = Date.now();
const sql = `INSERT INTO agents(id,display_name,created_at) VALUES(${quote(values.agent)},${quote(values.name ?? values.agent)},${now}) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name;\nINSERT INTO tokens(agent_id,token_hash,created_at) VALUES(${quote(values.agent)},'${hash}',${now});\n`;
if (values.out) writeFileSync(values.out, sql, { mode: 0o600, flag: "wx" });
process.stdout.write(`Bearer token (一度だけ表示):\n${token}\n`);
if (!values.out) process.stdout.write(`\n--- SQL (ハッシュのみ) ---\n${sql}`);
