/** Kept per browser tab, and gone when it closes. */
export interface Session {
  accessToken: string;
  wallet: string;
  expiresAt: string;
  /** Which browser wallet signed in. Missing after a login with a pasted token. */
  walletId?: string;
}

const SESSION = "clack.session";
const ticketKey = (desktopId: string) => `clack.ticket.${desktopId}`;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function write(key: string, value: string | undefined) {
  if (value === undefined) sessionStorage.removeItem(key);
  else sessionStorage.setItem(key, value);
  changed();
}

/** Text rather than an object, so that React sees the same value until it changes. */
export const sessionText = () => sessionStorage.getItem(SESSION);
export function parseSession(text: string | null): Session | undefined {
  if (!text) return undefined;
  try {
    const session = JSON.parse(text) as Session;
    return Date.parse(session.expiresAt) > Date.now() ? session : undefined;
  } catch {
    return undefined;
  }
}
export const saveSession = (session: Session | undefined) =>
  write(SESSION, session && JSON.stringify(session));

export const ticket = (desktopId: string) => sessionStorage.getItem(ticketKey(desktopId));
export const saveTicket = (desktopId: string, value: string | undefined) => write(ticketKey(desktopId), value);

/** Moves a live-view ticket out of the address bar, where it could be copied by accident. */
export function takeTicketFromUrl(desktopId: string) {
  const found = new URLSearchParams(location.hash.slice(1)).get("ticket");
  if (!found) return;
  history.replaceState(null, "", location.pathname + location.search);
  saveTicket(desktopId, found);
}

/** Reads a pasted access token. The API checks it; this only finds whose it is. */
export function sessionFromToken(token: string): Session {
  for (const part of token.trim().split(".")) {
    try {
      const claims = JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
      if (typeof claims["sub"] === "string" && typeof claims["exp"] === "number" && !claims["desktopId"]) {
        return { accessToken: token.trim(), wallet: claims["sub"], expiresAt: new Date(claims["exp"]).toISOString() };
      }
    } catch {
      // Not the part that holds the claims.
    }
  }
  throw new Error("That is not a CLACK access token");
}
