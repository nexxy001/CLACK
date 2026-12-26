"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { short } from "../lib/format.ts";
import { useSession } from "../lib/hooks.tsx";
import { saveSession } from "../lib/session.ts";

const pages = [
  ["/", "Overview"],
  ["/desktops", "Desktops"],
  ["/quickstart", "Agent quickstart"],
] as const;

export function Nav() {
  const path = usePathname();
  const session = useSession();
  return (
    <header className="border-b border-line bg-panel">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 sm:px-6">
        <Link href="/" className="font-mono text-lg font-bold tracking-tight">
          CLACK
        </Link>
        <nav className="flex gap-4 text-sm">
          {pages.map(([href, label]) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={active ? "font-medium" : "text-muted hover:text-ink"}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        {session && (
          <div className="ml-auto flex items-center gap-3 text-sm">
            <span className="font-mono text-muted">{short(session.wallet)}</span>
            <button type="button" className="text-muted hover:text-ink" onClick={() => saveSession(undefined)}>
              Sign out
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
