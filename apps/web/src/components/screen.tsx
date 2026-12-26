import { dollars } from "../lib/format.ts";
import type { Pricing } from "../lib/api.ts";

/** An empty desktop, in the shape of the real one. */
export const EmptyScreen = ({ pricing }: { pricing: Pricing | undefined }) => (
  <div className="flex aspect-[1280/800] flex-col rounded-lg border border-line bg-panel shadow-[0_24px_48px_-24px_rgb(11_15_25/0.18)]">
    <div className="flex h-10 items-center justify-between border-b border-line px-4 text-xs font-medium text-muted">
      <span>No desktop running</span>
      <span>{pricing && (pricing.paymentRequired ? `${dollars(pricing.hourlyUsd)} an hour` : "Free on this test server")}</span>
    </div>
    <p className="mt-auto max-w-sm p-5 text-xl leading-snug font-semibold tracking-display text-balance sm:p-7 sm:text-3xl">
      A browser, files and logins that stay put between sessions.
    </p>
  </div>
);
