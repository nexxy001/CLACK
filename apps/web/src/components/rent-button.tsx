"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { dollars } from "../lib/format.ts";
import { useApiUrl, usePolling, useSession, useTask } from "../lib/hooks.tsx";
import { fetchPricing, rentHour } from "../lib/rent.ts";
import { Button, buttonClass, Problem } from "./ui.tsx";

export function RentButton() {
  const api = useApiUrl();
  const router = useRouter();
  const session = useSession();
  const pricing = usePolling(useCallback(() => fetchPricing(api), [api]), 60_000).data;
  const task = useTask();
  return (
    <div className="flex flex-col items-start gap-2 md:items-end">
      {session ? (
        <Button
          kind="primary"
          size="large"
          disabled={!pricing || !!task.busy}
          onClick={() =>
            pricing &&
            task.run("rent", async () => {
              const desktop = await rentHour(api, session, pricing);
              router.push(`/desktops/${desktop.id}`);
            })
          }
        >
          {task.busy ? "Starting your desktop…" : "Rent a desktop"}
        </Button>
      ) : (
        // The Desktops page asks for the wallet.
        <Link href="/desktops" className={buttonClass({ kind: "primary", size: "large" })}>
          Rent a desktop
        </Link>
      )}
      <p className="min-h-5 text-sm text-muted">
        {pricing && (pricing.paymentRequired ? `${dollars(pricing.hourlyUsd)} for each hour` : "Free on this test server")}
      </p>
      <Problem>{task.error}</Problem>
    </div>
  );
}
