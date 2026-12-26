/** Dollars with cents, and more digits only when the amount needs them. */
export const dollars = (value: string | number) =>
  Number(value).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });

/** A decimal string of tokens, without turning large amounts into floats. */
export function tokens(value: string, digits = 4): string {
  const [whole = "0", fraction = ""] = value.split(".");
  const grouped = BigInt(whole).toLocaleString("en-US");
  const kept = fraction.slice(0, digits).replace(/0+$/, "");
  // Never show dust as nothing.
  if (whole === "0" && !kept && /[1-9]/.test(fraction)) return `<0.${"0".repeat(digits - 1)}1`;
  return kept ? `${grouped}.${kept}` : grouped;
}

export const short = (hex: string) => (hex.length > 14 ? `${hex.slice(0, 6)}…${hex.slice(-4)}` : hex);

export function ago(time: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(time)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/** `1:04:09`, or undefined once the time has passed. */
export function remaining(until: string | null, now: number): string | undefined {
  const seconds = until ? Math.floor((Date.parse(until) - now) / 1000) : 0;
  if (seconds <= 0) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

export const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
export const networkName = (chainId: number) => (chainId === 8453 ? "Base Mainnet" : "Base Sepolia");
