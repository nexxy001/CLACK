import type { Metadata } from "next";
import { Quickstart } from "../../components/quickstart.tsx";

export const metadata: Metadata = { title: "Agent quickstart" };

export default function Page() {
  return <Quickstart />;
}
