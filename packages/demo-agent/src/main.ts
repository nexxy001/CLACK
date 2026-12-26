/**
 * An agent that rents a desktop over MCP, pays with x402, uses the browser and
 * the shell, saves a snapshot and checks its own ERC-8004 liveness receipt.
 *
 *   pnpm demo [--url <page>] [--renew] [--keep]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentKey, root, setting } from "./env.ts";
import { verifyLiveness, type Liveness } from "./receipt.ts";

const { values: options } = parseArgs({
  options: {
    url: { type: "string", default: "https://example.com" },
    renew: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
  },
});
const page = new URL(options.url).href;
const api = (setting("PUBLIC_API_URL") ?? "http://localhost:8402").replace(/\/+$/, "");
const agentId = setting("DEMO_ERC8004_AGENT_ID");
const maxUsd = setting("DEMO_MAX_USD") ?? "1";
const TIMEOUT_MS = 180_000;

const facts: [string, string][] = [];
const done = (name: string, value: string) => {
  facts.push([name, value]);
  console.log(`✓ ${name}: ${value}`);
};

async function http<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(api + path, {
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  }).catch(() => {
    throw new Error(`No answer from ${api}. Start CLACK first; see README.md`);
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

async function main() {
  const { chainId, heartbeatSigner } = await http<{ chainId: number; heartbeatSigner: Address }>("/health");
  const pricing = await http<{ paymentRequired: boolean; hourlyUsd: string }>("/v1/pricing");
  const key = agentKey();
  if (!key && pricing.paymentRequired) {
    throw new Error("This server charges for desktops. Set DEMO_AGENT_PRIVATE_KEY to a wallet that holds USDC");
  }
  if (!key && agentId) throw new Error("DEMO_ERC8004_AGENT_ID needs the DEMO_AGENT_PRIVATE_KEY that owns it");
  const account = privateKeyToAccount(key ?? generatePrivateKey());
  done("Agent wallet", `${account.address}${key ? "" : " (made for this run)"}`);

  const { message } = await http<{ message: string }>("/v1/auth/challenge", { wallet: account.address });
  const signature = await account.signMessage({ message });
  const { accessToken } = await http<{ accessToken: string }>("/v1/auth/token", { message, signature });

  const mcp = new Client({ name: "clack-demo-agent", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${api}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await mcp.connect(transport as Parameters<typeof mcp.connect>[0]);
  // Pays only on this network, only in USDC and never more than the cap.
  const payer = new x402Client()
    .setSpendControls({ maxAmountPerPayment: `$${maxUsd}` })
    .register(`eip155:${chainId}`, new ExactEvmScheme(account));
  const paying = wrapMCPClientWithPayment(mcp, payer);
  done("MCP server", `${api}/mcp, ${(await mcp.listTools()).tools.length} tools`);

  const tool = async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) => {
    const result = await paying.callTool(name, args, { timeout: TIMEOUT_MS });
    const content = result.content as { type: string; text?: string; data?: string }[];
    const text = content.find((item) => item.type === "text")?.text;
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    if (result.paymentResponse?.success) done("x402 payment", `${name}, ${result.paymentResponse.transaction}`);
    return { value: (text ? JSON.parse(text) : {}) as T, image: content.find((item) => item.type === "image")?.data };
  };
  const shell = async (desktopId: string, command: string) => {
    const { value } = await tool<{ exitCode: number; stdout: string; stderr: string }>("shell", { desktopId, command });
    if (value.exitCode !== 0) throw new Error(`"${command}" failed: ${value.stderr}`);
    return value.stdout.trim();
  };

  type View = { desktop: { id: string; leaseExpiresAt: string } };
  const { desktop } = (await tool<View>("create_desktop", {
    payerWallet: account.address,
    ...(pricing.paymentRequired ? { paymentToken: "USDC" } : {}),
    ...(agentId ? { erc8004AgentId: agentId } : {}),
  })).value;
  const desktopId = desktop.id;
  done("Desktop", `${desktopId}, leased until ${desktop.leaseExpiresAt}`);

  try {
    const { value: live } = await tool<{ viewerUrl: string | null }>("get_live_view_url", { desktopId });
    // Anyone with this link can control the desktop, so it is not in the summary.
    if (live.viewerUrl) console.log(`  Watch it live: ${live.viewerUrl}`);

    await tool("key", { desktopId, combo: "ctrl+l" });
    await tool("type", { desktopId, text: page });
    await tool("key", { desktopId, combo: "Return" });
    done("Page opened", await loadedTitle(desktopId, shell));

    const { image } = await tool("screenshot", { desktopId });
    const png = Buffer.from(image ?? "", "base64");
    if (png.subarray(1, 4).toString("latin1") !== "PNG") throw new Error("The screenshot is not a PNG");
    const folder = join(root, ".clack-output");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${desktopId}.png`);
    writeFileSync(file, png);
    done("Screenshot", `${file}, ${png.length} bytes`);

    const note = `Written by ${account.address} at ${new Date().toISOString()}`;
    await shell(desktopId, `printf %s '${note}' > /data/home/demo.txt`);
    const { snapshot } = (await tool<{ snapshot: { id: string; version: number } }>("snapshot", { desktopId })).value;
    done("Snapshot", `${snapshot.id}, version ${snapshot.version}`);
    // The snapshot restarted the desktop, so this also proves the file persists.
    if ((await shell(desktopId, "cat /data/home/demo.txt")) !== note) throw new Error("The file did not survive");
    done("File kept", "/data/home/demo.txt is unchanged after the restart");

    if (agentId) {
      const answer = await http<Liveness>(`/v1/liveness/${agentId}`);
      await verifyLiveness(answer, { agentId, desktopId, chainId, signer: heartbeatSigner });
      const uptime = `${(answer.uptime24h.ratio * 100).toFixed(1)}% of ${answer.uptime24h.checks} checks`;
      done("ERC-8004 liveness", `agent ${agentId} is alive, signature by ${heartbeatSigner} is valid, uptime ${uptime}`);
    } else {
      console.log("- ERC-8004 liveness: skipped. Run `pnpm demo:register`, then set DEMO_ERC8004_AGENT_ID");
    }

    if (options.renew) {
      const renewed = (await tool<View>("renew_desktop", { desktopId })).value.desktop;
      const hours = (Date.parse(renewed.leaseExpiresAt) - Date.parse(desktop.leaseExpiresAt)) / 3_600_000;
      if (Math.abs(hours - 1) > 0.01) throw new Error(`Renewing added ${hours} hours`);
      done("Lease renewed", `until ${renewed.leaseExpiresAt}`);
    }
  } finally {
    if (options.keep) {
      done("Desktop kept", "it runs until the lease ends");
    } else {
      const { value } = await tool<{ snapshotId: string }>("destroy_desktop", { desktopId });
      done("Desktop stopped", `its data is kept in ${value.snapshotId}`);
    }
    await mcp.close();
  }

  const width = Math.max(...facts.map(([name]) => name.length));
  console.log(`\nVerified\n${facts.map(([name, value]) => `  ${name.padEnd(width)}  ${value}`).join("\n")}`);
}

/** Waits for the browser window to show a page other than its start page. */
async function loadedTitle(desktopId: string, shell: (id: string, command: string) => Promise<string>) {
  const read = "xdotool search --onlyvisible --class chromium getwindowname 2>/dev/null | tail -1";
  for (let i = 0; i < 40; i++) {
    const title = (await shell(desktopId, read)).replace(/ - Chromium$/, "");
    const loaded = title && !/^(chromium|new tab|about:blank|untitled)$/i.test(title) && !page.includes(title);
    if (loaded && (page !== "https://example.com/" || title === "Example Domain")) return `${page}, titled "${title}"`;
    await sleep(500);
  }
  throw new Error(`${page} did not load`);
}

await main().catch((error: Error) => {
  console.error(`\n✗ ${error.message}`);
  process.exitCode = 1;
});
