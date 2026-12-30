import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";

import { FinanciamentosClient } from "../_components/FinanciamentosClient";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Financiamentos" };

export default async function PaginaSolar() {
  const user = await requireAuth();
  const activeOrg = await resolveActiveOrg(user);
  if (!activeOrg) redirect("/app");
  return <FinanciamentosClient />;
}
