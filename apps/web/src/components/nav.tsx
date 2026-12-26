"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { WalletMenu } from "./wallet-menu.tsx";
import { Wordmark } from "./wordmark.tsx";

const pages = [
  ["/", "Overview"],
  ["/desktops", "Desktops"],
  ["/quickstart", "Connect Agent"],
] as const;

export function Nav() {
  const path = usePathname();
  return (
    <header className="sticky top-0 z-10 border-b border-line bg-panel/85 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 px-4 pt-3 sm:px-6 md:grid md:grid-cols-[1fr_auto_1fr] md:pt-0">
        <Link href="/" className="justify-self-start">
          <Wordmark />
        </Link>
        <nav className="order-last flex w-full justify-between gap-6 sm:justify-start md:order-none md:w-auto md:gap-10">
          {pages.map(([href, label]) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`-mb-px border-b-2 py-3 transition-colors md:py-5 ${active ? "border-accent font-medium text-accent" : "border-transparent text-muted hover:text-ink"}`}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="justify-self-end">
          <WalletMenu />
        </div>
      </div>
    </header>
  );
}
