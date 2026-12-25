// Creates .env from .env.example with fresh random secrets. Never overwrites.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const target = new URL(".env", root);
if (existsSync(target)) {
  console.log(".env already exists; left unchanged.");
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
