"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { dollars } from "../lib/format.ts";
import { useApiUrl, usePricing, useSession, useTask } from "../lib/hooks.tsx";
import { rentHour } from "../lib/rent.ts";
import { Button, buttonClass, Problem } from "./ui.tsx";

export function RentButton() {
  const api = useApiUrl();
  const router = useRouter();
  const session = useSession();
  const pricing = usePricing();
  const task = useTask();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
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
        <p className="min-h-6 text-muted">
          {pricing && (pricing.paymentRequired ? `${dollars(pricing.hourlyUsd)} an hour` : "Free on this test server")}
        </p>
      </div>
      <Problem>{task.error}</Problem>
    </div>
  );
}
