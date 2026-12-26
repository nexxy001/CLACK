import type { Metadata } from "next";
import { Quickstart } from "../../components/quickstart.tsx";

export const metadata: Metadata = { title: "Connect Agent" };

export default function Page() {
  return <Quickstart />;
}
