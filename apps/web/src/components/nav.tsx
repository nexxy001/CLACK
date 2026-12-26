"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Container } from "./ui.tsx";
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
    <header className="sticky top-0 z-10 border-b border-line bg-panel/95 backdrop-blur-sm">
      <Container className="flex flex-wrap items-center gap-x-12 pt-3 md:pt-0">
        <Link href="/">
          <Wordmark />
        </Link>
        <nav className="order-last flex w-full gap-7 text-[15px] font-medium md:order-none md:w-auto">
          {pages.map(([href, label]) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`-mb-px border-b-2 py-3 transition-colors md:py-5 ${active ? "border-accent" : "border-transparent text-muted hover:text-ink"}`}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto">
          <WalletMenu />
        </div>
      </Container>
    </header>
  );
}
