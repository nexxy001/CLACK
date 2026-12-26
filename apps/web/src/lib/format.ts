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
  const minutes = Math.floor((now - Date.parse(time)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`;
  const days = Math.floor(minutes / 1440);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** `1 hr 4 min`, with seconds near the end. Undefined once the time has passed. */
export function remaining(until: string | null, now: number): string | undefined {
  const seconds = until ? Math.floor((Date.parse(until) - now) / 1000) : 0;
  if (seconds <= 0) return undefined;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${seconds} sec`;
  if (minutes < 5) return `${minutes} min ${seconds % 60} sec`;
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

/** Desktops have no names, so the start of the id stands in for one. */
export const desktopName = (id: string) => `Desktop ${id.slice(0, 4).toUpperCase()}`;

export const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
export const networkName = (chainId: number) => (chainId === 8453 ? "Base Mainnet" : "Base Sepolia");
