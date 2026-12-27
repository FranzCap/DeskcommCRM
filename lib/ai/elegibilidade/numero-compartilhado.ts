/**
 * Número compartilhado entre organizações: o mesmo WhatsApp existe como canal
 * em mais de uma organização (ex.: central de boas-vindas/suporte e uma fila
 * de vendas). Cada canal declara `metadata.numero_compartilhado = true` e
 * `ai_gate = 'allowlist'` com `ai_gate_mode = 'pertencimento'`: a IA de cada
 * organização só responde quem já está no banco dela (contato carimbado).
 *
 * Quando a mesma pessoa está nos dois bancos de verdade, desempata a conversa
 * de origem: vence a organização com a última abordagem registrada
 * (`conversations.last_outbound_at` mais recente no canal compartilhado);
 * sem abordagem de nenhum lado, vence a conversa criada primeiro. O desempate
 * é determinístico — os dois lados leem o mesmo vencedor — então nunca há
 * duas respostas à mesma mensagem.
 */
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface CandidataNumeroCompartilhado {
  organizationId: string;
  /** Última abordagem registrada desta organização para a pessoa. */
  ultimaAbordagem: Date | null;
  /** Conversa mais antiga desta organização para a pessoa no canal. */
  conversaMaisAntiga: Date | null;
}

/** Vencedora do desempate, ou `null` se não há candidata. */
export function vencedoraNumeroCompartilhado(
  candidatas: readonly CandidataNumeroCompartilhado[],
): string | null {
  const ordenadas = [...candidatas].sort((a, b) => {
    const abA = a.ultimaAbordagem?.getTime() ?? Number.NEGATIVE_INFINITY;
    const abB = b.ultimaAbordagem?.getTime() ?? Number.NEGATIVE_INFINITY;
    if (abA !== abB) return abB - abA;
    const cvA = a.conversaMaisAntiga?.getTime() ?? Number.POSITIVE_INFINITY;
    const cvB = b.conversaMaisAntiga?.getTime() ?? Number.POSITIVE_INFINITY;
    if (cvA !== cvB) return cvA - cvB;
    return a.organizationId < b.organizationId ? -1 : 1;
  });
  return ordenadas[0]?.organizationId ?? null;
}

export function canalNumeroCompartilhado(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>)["numero_compartilhado"] === true
  );
}

interface LinhaCandidata {
  organization_id: string;
  ultima_abordagem: Date | string | null;
  conversa_mais_antiga: Date | string | null;
}

function paraData(v: Date | string | null): Date | null {
  if (v === null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * `true` quando outra organização do mesmo número é a dona da conversa desta
 * pessoa — esta organização deve ignorar. Só candidata quem tem a pessoa
 * carimbada no banco dela, em canal compartilhado do mesmo número.
 */
export async function outraOrgDonaDaConversaPg(
  pool: pg.Pool,
  input: { organizationId: string; channelPhone: string; contactPhone: string },
): Promise<boolean> {
  const { rows } = await pool.query<LinhaCandidata>(
    `select cs.organization_id,
            max(cv.last_outbound_at) as ultima_abordagem,
            min(cv.created_at) as conversa_mais_antiga
       from channel_sessions cs
       join contacts ct
         on ct.organization_id = cs.organization_id
        and ct.phone_number = $2
        and ct.ai_authorized_at is not null
        and ct.ai_opt_out = false
       left join conversations cv
         on cv.organization_id = cs.organization_id
        and cv.contact_id = ct.id
        and cv.channel_session_id = cs.id
      where cs.phone_number = $1
        and cs.archived_at is null
        and cs.metadata->>'numero_compartilhado' = 'true'
        and cs.metadata->>'ai_gate' = 'allowlist'
      group by cs.organization_id`,
    [input.channelPhone, input.contactPhone],
  );
  const vencedora = vencedoraNumeroCompartilhado(
    rows.map((r) => ({
      organizationId: r.organization_id,
      ultimaAbordagem: paraData(r.ultima_abordagem),
      conversaMaisAntiga: paraData(r.conversa_mais_antiga),
    })),
  );
  return vencedora !== null && vencedora !== input.organizationId;
}

/** Espelho via supabase-js (service role) da consulta acima. */
export async function outraOrgDonaDaConversaSupabase(
  admin: Pick<SupabaseClient, "from">,
  input: { organizationId: string; channelPhone: string; contactPhone: string },
): Promise<boolean> {
  const { data: canais, error: erroCanais } = await admin
    .from("channel_sessions")
    .select("id, organization_id, metadata")
    .eq("phone_number", input.channelPhone)
    .is("archived_at", null);
  if (erroCanais) throw new Error(`numero compartilhado: canais — ${erroCanais.message}`);
  const compartilhados = (canais ?? []).filter(
    (c) =>
      canalNumeroCompartilhado(c.metadata) &&
      (c.metadata as Record<string, unknown>)["ai_gate"] === "allowlist",
  );
  if (compartilhados.length < 2) return false;

  const orgIds = [...new Set(compartilhados.map((c) => c.organization_id as string))];
  const { data: contatos, error: erroContatos } = await admin
    .from("contacts")
    .select("id, organization_id")
    .in("organization_id", orgIds)
    .eq("phone_number", input.contactPhone)
    .not("ai_authorized_at", "is", null)
    .eq("ai_opt_out", false);
  if (erroContatos) throw new Error(`numero compartilhado: contatos — ${erroContatos.message}`);
  if (!contatos || contatos.length === 0) return false;

  const canalPorOrg = new Map(compartilhados.map((c) => [c.organization_id as string, c.id as string]));
  const candidatas: CandidataNumeroCompartilhado[] = [];
  for (const contato of contatos) {
    const orgId = contato.organization_id as string;
    const { data: conversas, error: erroConversas } = await admin
      .from("conversations")
      .select("last_outbound_at, created_at")
      .eq("organization_id", orgId)
      .eq("contact_id", contato.id as string)
      .eq("channel_session_id", canalPorOrg.get(orgId) ?? "");
    if (erroConversas) {
      throw new Error(`numero compartilhado: conversas — ${erroConversas.message}`);
    }
    const abordagens = (conversas ?? [])
      .map((c) => paraData(c.last_outbound_at as string | null))
      .filter((d): d is Date => d !== null);
    const criadas = (conversas ?? [])
      .map((c) => paraData(c.created_at as string | null))
      .filter((d): d is Date => d !== null);
    candidatas.push({
      organizationId: orgId,
      ultimaAbordagem: abordagens.length
        ? new Date(Math.max(...abordagens.map((d) => d.getTime())))
        : null,
      conversaMaisAntiga: criadas.length
        ? new Date(Math.min(...criadas.map((d) => d.getTime())))
        : null,
    });
  }
  const vencedora = vencedoraNumeroCompartilhado(candidatas);
  return vencedora !== null && vencedora !== input.organizationId;
}
