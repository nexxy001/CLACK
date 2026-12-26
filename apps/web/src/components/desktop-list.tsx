"use client";
import Link from "next/link";
import { useMemo } from "react";
import { call, type Desktop } from "../lib/api.ts";
import { desktopName, remaining, short } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, usePricing, useSession } from "../lib/hooks.tsx";
import type { Session } from "../lib/session.ts";
import { RentButton } from "./rent-button.tsx";
import { EmptyScreen } from "./screen.tsx";
import { SignInForm } from "./sign-in.tsx";
import { Band, buttonClass, Container, linkClass, PageTitle, Pill, Problem, Waiting, type Tone } from "./ui.tsx";

export function DesktopsPage() {
  const session = useSession();
  return (
    <>
      <Container className="flex flex-wrap items-end justify-between gap-x-10 gap-y-8 py-12 sm:py-16">
        <PageTitle title="Your desktops">Open one to watch your agent work, or step in yourself.</PageTitle>
        {session && <RentButton />}
      </Container>
      <Band>
        <Container className="py-10 sm:py-14">
          <MyDesktops />
        </Container>
      </Band>
    </>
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

/** `heading` goes above the list. The invitations have their own. */
export function MyDesktops({ heading }: { heading?: React.ReactNode }) {
  const session = useSession();
  if (session === null) return <div className="min-h-64" />;
  if (session) return <Rows session={session} heading={heading} />;
  return (
    <Invitation title="Connect your wallet to see your desktops.">
      <SignInForm />
    </Invitation>
  );
}

function Invitation({ title, children }: { title: string; children: React.ReactNode }) {
  const pricing = usePricing();
  return (
    <div className="grid items-center gap-10 lg:grid-cols-2 lg:gap-16">
      <div className="max-w-md">
        <h2 className="mb-4 text-3xl leading-tight text-balance sm:text-4xl sm:leading-[1.1]">{title}</h2>
        {children}
      </div>
      <EmptyScreen pricing={pricing} />
    </div>
  );
}

function Rows({ session, heading }: { session: Session; heading: React.ReactNode }) {
  const api = useApiUrl();
  const now = useNow();
  const list = useMemo(
    () => () => call<{ desktops: Desktop[] }>(api, "/v1/desktops", { token: session.accessToken }),
    [api, session.accessToken],
  );
  const { data, error } = usePolling(list, 5000);
  return (
    <div>
      {data?.desktops.length !== 0 && heading}
      <Problem>{error?.message}</Problem>
      {!data ? (
        !error && <Waiting failed={false} />
      ) : data.desktops.length === 0 ? (
        <Invitation title="Your first desktop is a click away.">
          <p className="text-muted">
            Rent one above. Or{" "}
            <Link href="/quickstart" className={linkClass}>connect your agent</Link>{" "}
            and let it rent its own.
          </p>
        </Invitation>
      ) : (
        <ul className="divide-y divide-line border-y border-line">
          {data.desktops.map((desktop) => {
            const left = remaining(desktop.leaseExpiresAt, now);
            const { tone, label } = describe(desktop, left);
            return (
              <li key={desktop.id} className="grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-4 py-6 lg:grid-cols-4 lg:gap-x-0">
                <div>
                  <p className="text-xl font-semibold tracking-display">{desktopName(desktop.id)}</p>
                  <p className="text-xs text-muted" title={desktop.id}>{short(desktop.id)}</p>
                </div>
                <div className="justify-self-end lg:justify-self-start lg:pl-8">
                  <Pill tone={tone}>{label}</Pill>
                </div>
                <p className="text-xl font-semibold tracking-display lg:pl-8">{left ? `${left} left` : "No time left"}</p>
                <Link href={`/desktops/${desktop.id}`} className={`${buttonClass({ kind: "ink" })} justify-self-end`}>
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
