import type { Metadata } from "next";
import { Console } from "../../../components/console.tsx";

export const metadata: Metadata = { title: "Desktop console" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Console key={id} id={id} />;
}
