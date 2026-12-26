import type { Metadata } from "next";
import { DesktopList } from "../../components/desktop-list.tsx";

export const metadata: Metadata = { title: "Desktops" };

export default function Page() {
  return <DesktopList />;
}
