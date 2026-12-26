/** The API's answers, as far as the dashboard uses them. */
export interface Stats {
  chainId: number;
  activeDesktops: number;
  totalBilledHours: number;
  totalPayments: number;
  revenue: {
    usd: string;
    byToken: Record<string, string>;
    hourly: { hour: string; usd: string; payments: number }[];
  };
  protocolMargin: { percent: number; router: string | null };
  registry: { address: string; bindings: number; receipts: number; agentsWithHeartbeat: number } | null;
  burn: { tokenAddress: string | null; totalBurned: string; burnTransactions: number };
}
interface Tx {
  txHash: string;
  explorerUrl: string;
}
export interface Receipts {
  rentals: (Tx & { kind: "create" | "renew"; payer: string; token: string; amount: string; settledAt: string })[];
  marginForwards: (Tx & { token: string; amount: string; confirmedAt: string })[];
  registryRecords: (Tx & { kind: "binding" | "receipt" | "heartbeat"; recordedAt: string })[];
  burns: (Tx & { amount: string; blockNumber: number })[];
}
export interface AgentHeartbeat {
  erc8004AgentId: string;
  alive: boolean;
  latencyMs: number | null;
  checkedAt: string;
  uptime24h: { checks: number; ratio: number };
}
export interface Pricing {
  chainId: number;
  paymentRequired: boolean;
  hourlyUsd: string;
  tokens: { symbol: string; hourlyAmount: string; decimals: number }[];
  holderDiscounts: {
    tokenAddress: string | null;
    tiers: { minBalance: number; discountPercent: number; hourlyUsd: string; maxDesktops: number }[];
  };
}
export interface Desktop {
  id: string;
  status: "provisioning" | "running" | "suspended" | "archived" | "deleted" | "failed";
  ownerWallet: string;
  erc8004AgentId: string | null;
  leaseExpiresAt: string | null;
  control: { mode: "AGENT_CONTROL" | "HUMAN_CONTROL"; reason: string | null };
}
export interface Snapshot {
  id: string;
  version: number;
  kind: "manual" | "safety" | "archive";
  sizeBytes: number;
  createdAt: string;
}

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CallOptions {
  method?: "GET" | "POST" | "DELETE";
  body?: object;
  token?: string | undefined;
  headers?: Record<string, string>;
}

export function send(apiUrl: string, path: string, options: CallOptions = {}): Promise<Response> {
  const { method = "GET", body, token, headers } = options;
  return fetch(apiUrl + path, {
    method,
    cache: "no-store",
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => {
    throw new ApiFailure(0, "unreachable", "CLACK isn't answering right now. Please try again in a moment.");
  });
}

export async function read<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => undefined)) as
    | (T & { error?: { code: string; message: string } })
    | undefined;
  if (response.ok && body) return body;
  throw new ApiFailure(
    response.status,
    body?.error?.code ?? "error",
    body?.error?.message ?? `The API answered ${response.status}`,
  );
}

export const call = async <T,>(apiUrl: string, path: string, options?: CallOptions): Promise<T> =>
  read<T>(await send(apiUrl, path, options));
