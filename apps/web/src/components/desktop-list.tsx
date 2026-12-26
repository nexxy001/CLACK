"use client";
import Link from "next/link";
import { useMemo } from "react";
import { call, type Desktop } from "../lib/api.ts";
import { desktopName, remaining, short } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useSession } from "../lib/hooks.tsx";
import type { Session } from "../lib/session.ts";
import { IconTile } from "./icons.tsx";
import { RentButton } from "./rent-button.tsx";
import { SignIn } from "./sign-in.tsx";
import { buttonClass, PageTitle, Pill, Problem, Waiting, type Tone } from "./ui.tsx";

export function DesktopsPage() {
  const session = useSession();
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-5">
        <PageTitle title="Your desktops">Open one to watch your agent work, or step in yourself.</PageTitle>
        {session && <RentButton />}
      </div>
      {session ? (
        <DesktopCards session={session} />
      ) : (
        session === undefined && (
          <SignIn title="Connect your wallet">
            <p>Your desktops belong to your wallet. Connect it to see them or to rent a new one.</p>
          </SignIn>
        )
      )}
    </div>
  );
}

/** What a desktop is doing, in words anyone can read. */
export function describe(desktop: Desktop, left: string | undefined): { tone: Tone; label: string } {
  switch (desktop.status) {
    case "running":
      if (!left) return { tone: "muted", label: "Time is up" };
      return desktop.control.mode === "HUMAN_CONTROL"
        ? { tone: "human", label: "You're in control" }
        : { tone: "good", label: "Agent is driving" };
    case "provisioning":
      return { tone: "info", label: "Starting up" };
    case "suspended":
    case "archived":
      return { tone: "muted", label: "Paused, files kept" };
    case "deleted":
      return { tone: "bad", label: "Deleted" };
    case "failed":
      return { tone: "bad", label: "Couldn't start" };
  }
}

export function DesktopCards({ session }: { session: Session }) {
  const api = useApiUrl();
  const now = useNow();
  const list = useMemo(
    () => () => call<{ desktops: Desktop[] }>(api, "/v1/desktops", { token: session.accessToken }),
    [api, session.accessToken],
  );
  const { data, error } = usePolling(list, 5000);
  return (
    <div className="space-y-4">
      <Problem>{error?.message}</Problem>
      {!data ? (
        !error && <Waiting failed={false} />
      ) : data.desktops.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-tint-strong bg-panel px-6 py-10 text-center">
          <p className="font-medium">No desktops yet</p>
          <p className="mt-1 text-sm text-muted">
            Rent one above, or{" "}
            <Link href="/quickstart" className="text-accent underline-offset-4 hover:underline">
              connect your agent
            </Link>{" "}
            and let it rent its own.
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {data.desktops.map((desktop) => {
            const left = remaining(desktop.leaseExpiresAt, now);
            const { tone, label } = describe(desktop, left);
            return (
              <li
                key={desktop.id}
                className="flex flex-wrap items-center gap-x-5 gap-y-4 rounded-2xl border border-line bg-panel p-4 transition-colors hover:border-tint-strong sm:px-5"
              >
                <IconTile name="desktop" />
                <div className="mr-auto min-w-0">
                  <p className="font-medium">{desktopName(desktop.id)}</p>
                  <p className="font-mono text-xs text-muted" title={desktop.id}>{short(desktop.id)}</p>
                </div>
                <Pill tone={tone}>{label}</Pill>
                <p className="text-sm text-muted tabular-nums sm:min-w-28 sm:text-right">{left ? `${left} left` : "No time left"}</p>
                <Link href={`/desktops/${desktop.id}`} className={`${buttonClass()} max-sm:w-full`}>
                  Open desktop
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
