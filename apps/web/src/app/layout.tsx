import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import { Nav } from "../components/nav.tsx";
import { ApiProvider } from "../lib/hooks.tsx";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "CLACK", template: "%s · CLACK" },
  description: "Persistent cloud desktops that AI agents rent by the hour on Base",
};
// The API address is read when a page is served, so one build fits every deployment.
export const dynamic = "force-dynamic";

export default function Layout({ children }: { children: React.ReactNode }) {
  const apiUrl = (process.env["PUBLIC_API_URL"] || "http://localhost:8402").replace(/\/+$/, "");
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="font-sans antialiased">
        <ApiProvider url={apiUrl}>
          <Nav />
          <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</main>
        </ApiProvider>
      </body>
    </html>
  );
}
