// Creates .env from .env.example with fresh random secrets. In an existing .env
// it only adds settings that are missing, and never changes a value.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const target = new URL(".env", root);
if (existsSync(target)) {
  const names = (file) => [...readFileSync(file, "utf8").matchAll(/^([A-Z0-9_]+)=.*$/gm)];
  const known = new Set(names(target).map(([, name]) => name));
  const missing = names(new URL(".env.example", root)).filter(([, name]) => !known.has(name));
  if (missing.length > 0) {
    appendFileSync(target, `\n# Added by env:init. Described in .env.example.\n${missing.map(([line]) => line).join("\n")}\n`);
  }
  console.log(`.env already exists; ${missing.length ? `added ${missing.map(([, name]) => name).join(", ")}` : "nothing to add"}.`);
  process.exit();
}
const password = randomBytes(18).toString("hex");
const values = {
  CLACK_MASTER_KEY: randomBytes(32).toString("base64"),
  CLACK_API_SECRET: randomBytes(32).toString("hex"),
  CLACK_AGENT_KEY: randomBytes(32).toString("hex"),
  POSTGRES_PASSWORD: password,
  // Free local testing. Production refuses this value.
  X402_ENFORCE: "false",
  DATABASE_URL: `postgres://clack:${password}@127.0.0.1:54329/clack`,
};
let text = readFileSync(new URL(".env.example", root), "utf8");
for (const [name, value] of Object.entries(values)) {
  text = text.replace(new RegExp(`^${name}=.*$`, "m"), `${name}=${value}`);
}
writeFileSync(target, text, { mode: 0o600, flag: "wx" });
console.log("Created .env with new random secrets. Back up CLACK_MASTER_KEY and CLACK_AGENT_KEY.");
console.log("Payment is off (X402_ENFORCE=false). To charge, set it to true and set TREASURY_ADDRESS.");
