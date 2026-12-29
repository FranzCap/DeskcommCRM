import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";

import { OperacaoClient } from "../_components/OperacaoClient";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Operação" };

export default async function PaginaSolar() {
  const user = await requireAuth();
  const activeOrg = await resolveActiveOrg(user);
  if (!activeOrg) redirect("/app");
  return <OperacaoClient />;
}
