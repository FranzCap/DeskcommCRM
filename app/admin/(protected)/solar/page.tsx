import type { Metadata } from "next";

import { SolarOperadorClient } from "./_client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Solar — operação" };

export default function AdminSolarPage() {
  return <SolarOperadorClient />;
}
