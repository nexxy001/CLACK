import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { NextConfig } from "next";

const root = join(import.meta.dirname, "../..");
// In a checkout, take the API address from the root .env. Only this one setting:
// the dashboard has no use for the secrets in there.
const file = join(root, ".env");
if (!process.env["PUBLIC_API_URL"] && existsSync(file)) {
  const url = parseEnv(readFileSync(file, "utf8"))["PUBLIC_API_URL"];
  if (url) process.env["PUBLIC_API_URL"] = url;
}

const config: NextConfig = {
  // For the Docker image. Needs symlinks, which Windows reserves for admins.
  ...(process.env["NEXT_OUTPUT"] === "standalone" ? { output: "standalone" as const } : {}),
  outputFileTracingRoot: root,
  turbopack: { root },
  poweredByHeader: false,
  headers: async () => [
    {
      source: "/(.*)",
      headers: [
        // A framed console could trick someone into taking control.
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    },
  ],
};
export default config;
