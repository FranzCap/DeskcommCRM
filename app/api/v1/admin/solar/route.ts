import { randomUUID } from "node:crypto";

import { fail, ok } from "@/lib/api/wrappers";
import {
  falhaDaEscritaDePlatformAdmin,
  requirePlatformAdmin,
} from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET /api/v1/admin/solar — visão cruzada do operador: por empresa,
 * decisões pendentes/vencidas, sessões de WhatsApp com problema, propostas
 * aguardando resposta e financiamentos parados. Só platform admin; os
 * números são contados nas tabelas reais, empresa a empresa.
 */
export async function GET() {
  const requestId = randomUUID();
  try {
    await requirePlatformAdmin();
  } catch (err) {
    return falhaDaEscritaDePlatformAdmin(err, requestId);
  }
  const db = createAdminClient();
  const agora = new Date();
  const paradoDesde = new Date(agora.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();

  const [orgs, decisoes, sessoes, propostas, financiamentos] = await Promise.all([
    db.from("organizations").select("id, display_name, status").order("display_name").limit(500),
    db.from("solar_decisoes").select("organization_id, prazo").eq("status", "pendente").limit(5000),
    db
      .from("channel_sessions")
      .select("organization_id, status, display_name, phone_number")
      .neq("status", "WORKING")
      .limit(5000),
    db.from("crm_proposals").select("organization_id").eq("status", "enviada").limit(5000),
    db
      .from("solar_financiamentos")
      .select("organization_id, status, updated_at")
      .in("status", ["a_subir", "enviado", "em_analise"])
      .limit(5000),
  ]);
  if (orgs.error || decisoes.error || sessoes.error || propostas.error || financiamentos.error) {
    return fail("internal_error", "Não foi possível montar a visão do operador.", 500, {
      requestId,
    });
  }

  type Linha = {
    organization_id: string;
    nome: string;
    decisoes_pendentes: number;
    decisoes_vencidas: number;
    sessoes_com_problema: { nome: string | null; status: string }[];
    propostas_aguardando: number;
    financiamentos_parados: number;
  };
  const porOrg = new Map<string, Linha>();
  for (const org of orgs.data ?? []) {
    porOrg.set(org.id, {
      organization_id: org.id,
      nome: org.display_name,
      decisoes_pendentes: 0,
      decisoes_vencidas: 0,
      sessoes_com_problema: [],
      propostas_aguardando: 0,
      financiamentos_parados: 0,
    });
  }
  for (const d of decisoes.data ?? []) {
    const linha = porOrg.get(d.organization_id);
    if (!linha) continue;
    linha.decisoes_pendentes++;
    if (d.prazo && d.prazo < agora.toISOString()) linha.decisoes_vencidas++;
  }
  for (const s of sessoes.data ?? []) {
    const linha = porOrg.get(s.organization_id);
    if (linha) linha.sessoes_com_problema.push({ nome: s.display_name, status: s.status });
  }
  for (const p of propostas.data ?? []) {
    const linha = porOrg.get(p.organization_id);
    if (linha) linha.propostas_aguardando++;
  }
  for (const f of financiamentos.data ?? []) {
    const linha = porOrg.get(f.organization_id);
    if (linha && f.updated_at < paradoDesde) linha.financiamentos_parados++;
  }

  const empresas = [...porOrg.values()]
    .filter(
      (l) =>
        l.decisoes_pendentes > 0 ||
        l.sessoes_com_problema.length > 0 ||
        l.propostas_aguardando > 0 ||
        l.financiamentos_parados > 0,
    )
    .sort(
      (a, b) =>
        b.decisoes_vencidas - a.decisoes_vencidas ||
        b.decisoes_pendentes - a.decisoes_pendentes ||
        b.financiamentos_parados - a.financiamentos_parados,
    );

  return ok({ empresas, total_de_empresas: porOrg.size }, { requestId });
}
