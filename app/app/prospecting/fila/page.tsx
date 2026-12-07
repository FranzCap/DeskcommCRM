import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";
import { FilaB2BClient } from "./_client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Fila B2B" };
export default async function FilaB2BPage() {
  const user = await requireAuth();
  const org = await resolveActiveOrg(user);
  if (org?.role !== "admin") redirect("/app/inbox");
  return <FilaB2BClient />;
}
