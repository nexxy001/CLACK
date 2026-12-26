import { GeistMono } from "geist/font/mono";
import type { Metadata } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import { Nav } from "../components/nav.tsx";
import { ApiProvider } from "../lib/hooks.tsx";
import "./globals.css";

const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], variable: "--font-jakarta" });

export const metadata: Metadata = {
  title: { default: "CLACK", template: "%s · CLACK" },
  description: "Cloud desktops for your AI agents, rented by the hour on Base",
};
// The API address is read when a page is served, so one build fits every deployment.
export const dynamic = "force-dynamic";

export default function Layout({ children }: { children: React.ReactNode }) {
  const apiUrl = (process.env["PUBLIC_API_URL"] || "http://localhost:8402").replace(/\/+$/, "");
  return (
    <html lang="en" className={`${jakarta.variable} ${GeistMono.variable}`}>
      <body className="font-sans antialiased">
        <ApiProvider url={apiUrl}>
          <Nav />
          <main className="pb-20">{children}</main>
        </ApiProvider>
      </body>
    </html>
  );
}
