import { randomUUID } from "node:crypto";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { inicioDoDiaNoFuso, montarPainel, somarValorEmNegociacao } from "@/lib/solar/kpi";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET /api/v1/solar/painel — os números da home solar, contados nas MESMAS
 * tabelas do kanban (crm_leads/crm_proposals/conversations) para bater com
 * o quadro. Sem lead, devolve zero e o próximo passo — nunca número
 * inventado. "Hoje" é o dia no fuso da empresa.
 */
export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_painel" });
  if (!auth.ok) return auth.response;
  const orgId = auth.org.orgId;
  const db = createAdminClient();

  const { data: org } = await db
    .from("organizations")
    .select("timezone")
    .eq("id", orgId)
    .maybeSingle();
  const inicioDoDia = inicioDoDiaNoFuso(new Date(), org?.timezone ?? "America/Sao_Paulo");

  const contar = async (
    tabela: string,
    aplicar: (q: ReturnType<typeof base>) => ReturnType<typeof base>,
  ): Promise<number | null> => {
    const { count, error } = await aplicar(base(tabela));
    return error ? null : (count ?? 0);
  };
  const base = (tabela: string) =>
    db.from(tabela).select("id", { count: "exact", head: true }).eq("organization_id", orgId);

  const [leadsHoje, totalLeads, emConversa, propostas, financiamentos, decisoes, sessoes] =
    await Promise.all([
      contar("crm_leads", (q) => q.gte("created_at", inicioDoDia)),
      contar("crm_leads", (q) => q),
      // Em conversa = conversa aberta (o mesmo status que o inbox trabalha).
      contar("conversations", (q) => q.eq("status", "open").eq("is_group", false)),
      // Proposta apresentada = proposta enviada (sent_at preenchido no envio).
      contar("crm_proposals", (q) => q.not("sent_at", "is", null)),
      contar("solar_financiamentos", (q) => q.in("status", ["aprovado", "assinado"])),
      contar("solar_decisoes", (q) => q.eq("status", "pendente")),
      contar("channel_sessions", (q) => q.eq("status", "WORKING")),
    ]);

  // Valor em negociação: soma dos leads abertos, paginando para não cortar
  // em 1000 linhas em silêncio.
  let valor = 0;
  for (let de = 0; ; de += 1000) {
    const { data, error } = await db
      .from("crm_leads")
      .select("status, value_cents")
      .eq("organization_id", orgId)
      .eq("status", "open")
      .range(de, de + 999);
    if (error) {
      return fail("internal_error", "Não foi possível montar o painel agora.", 500, { requestId });
    }
    valor += somarValorEmNegociacao(data ?? []);
    if (!data || data.length < 1000) break;
  }

  if (
    leadsHoje === null ||
    totalLeads === null ||
    emConversa === null ||
    propostas === null ||
    financiamentos === null ||
    decisoes === null ||
    sessoes === null
  ) {
    return fail("internal_error", "Não foi possível montar o painel agora.", 500, { requestId });
  }

  return ok(
    montarPainel({
      leads_hoje: leadsHoje,
      em_conversa: emConversa,
      propostas_apresentadas: propostas,
      financiamentos_aprovados: financiamentos,
      valor_em_negociacao_cents: valor,
      total_de_leads: totalLeads,
      whatsapp_conectado: sessoes > 0,
      decisoes_pendentes: decisoes,
    }),
    { requestId },
  );
}
