import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);
const patterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-[A-Za-z0-9]{32,})\b/,
  /Bearer\s+[A-Za-z0-9_\-+/=]{32,}/,
  /\bwhsec_[A-Za-z0-9+/=]{32,}/,
];
let failed = false;
for (const file of files) {
  if (file === "package-lock.json") continue;
  const text = readFileSync(file, "utf8");
  if (patterns.some((pattern) => pattern.test(text))) {
    console.error(`Potential secret: ${file} (value redacted)`);
    failed = true;
  }
}
if (failed) process.exitCode = 1;
else console.log("Secret scan passed (heuristic).");
