import type { Metadata } from "next";
import { DesktopsPage } from "../../components/desktop-list.tsx";

export const metadata: Metadata = { title: "Desktops" };

export default function Page() {
  return <DesktopsPage />;
}
