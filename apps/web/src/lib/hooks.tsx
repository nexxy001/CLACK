"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fetchPricing } from "./rent.ts";
import { parseSession, sessionText, subscribe, ticket, type Session } from "./session.ts";

const ApiUrl = createContext("");
export function ApiProvider({ url, children }: { url: string; children: React.ReactNode }) {
  return <ApiUrl value={url}>{children}</ApiUrl>;
}
export const useApiUrl = () => useContext(ApiUrl);

/** `null` while the page is still being rendered on the server. */
export function useSession(): Session | undefined | null {
  const text = useSyncExternalStore<string | null | undefined>(subscribe, sessionText, () => undefined);
  return useMemo(() => (text === undefined ? null : parseSession(text)), [text]);
}
export const useTicket = (desktopId: string) =>
  useSyncExternalStore(subscribe, () => ticket(desktopId), () => null);

/** Runs a query now and every `ms`, and keeps the last good answer. */
export function usePolling<T>(query: (() => Promise<T>) | undefined, ms: number) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const run = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!query) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let latest = 0;
    const once = async () => {
      const id = ++latest;
      const next = await query().then(
        (data) => ({ data }),
        (error: Error) => ({ error }),
      );
      // A slower, older answer must not replace a newer one.
      if (!stopped && id === latest) setState((old) => ("data" in next ? next : { ...old, ...next }));
    };
    const loop = async () => {
      if (!document.hidden) await once();
      if (!stopped) timer = setTimeout(loop, ms);
    };
    const onShow = () => void (!document.hidden && once());
    run.current = once;
    void loop();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [query, ms]);
  const refresh = useCallback(() => run.current(), []);
  return { ...state, refresh };
}

export function usePricing() {
  const api = useApiUrl();
  return usePolling(useCallback(() => fetchPricing(api), [api]), 60_000).data;
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** One button press at a time, with its error for display. */
export function useTask() {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const run = useCallback(async (name: string, task: () => Promise<unknown>) => {
    setBusy(name);
    setError(undefined);
    try {
      await task();
    } catch (cause) {
      const { shortMessage, message } = cause as { shortMessage?: string; message: string };
      setError(shortMessage ?? message);
    } finally {
      setBusy(undefined);
    }
  }, []);
  return { busy, error, run };
}
