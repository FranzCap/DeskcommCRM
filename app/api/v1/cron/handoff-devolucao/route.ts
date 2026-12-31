/**
 * GET/POST /api/v1/cron/handoff-devolucao — devolve ao agente de IA a conversa
 * que ficou com uma pessoa e passou do prazo sem nenhum sinal dela.
 *
 * ## O que faz, e o que NÃO faz
 *
 * Para cada organização, varre as conversas que estão com humano de forma
 * durável — handoff formal (`bot_silenced_until = 'infinity'`),
 * `assignee_kind = 'user'` ou `assigned_to_user_id` preenchido — e devolve as
 * que passaram do prazo contado do ÚLTIMO sinal humano. O prazo padrão é 1 h
 * (organização que nunca configurou); o prazo pode ser outro por organização
 * (`settings.routing.handoff_return_after_minutes`) ou por número
 * (`channel_routing_policies.handoff_return_after_minutes`, que vence o da
 * organização). A regra pura (quem vence, o que fica de fora, e por quê) mora
 * em `lib/escalacao/devolucao-automatica.ts`.
 *
 * NÃO tem regra própria de devolução: cada conversa vencida passa por
 * `devolverAtendimentoAoAgente`, a MESMA função do botão da tela e da tool do
 * agente — solta as três travas, grava checkpoint, emite `ai.handoff_resolved`
 * (que retoma o follow-up pausado) e a atividade na linha do tempo. Uma
 * segunda regra aqui seria o defeito que `retomada.ts` existe para consertar.
 *
 * Organização que DESLIGOU o prazo de propósito (`null` explícito): nada
 * acontece — é a IA-06 de sempre. E cada devolução abre um aviso na Central
 * (`avisarHandoffParado`): o dono fica sabendo que a conversa ficou parada o
 * prazo inteiro sem ninguém da equipe responder.
 *
 * ## Por que 5 em 5 minutos
 *
 * O prazo mínimo é 5 min e o piso do crond é 1; rodar a cada minuto seria 60
 * varreduras/h em toda instalação para um prazo que a maioria vai deixar em
 * 30–60 min. Cinco minutos de atraso sobre o prazo escolhido não muda nada
 * para quem está esperando há uma hora.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed). Audita SÓ quando devolveu algo — varredura
 * vazia não é mutação (`tests/unit/cron-audita-so-quando-ha-efeito.test.ts`).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  lerPrazoDeDevolucaoMinutos,
  prazoDoNumeroValido,
  selecionarVencidas,
  ultimoSinalHumanoMs,
  type ConversaEmHandoff,
} from "@/lib/escalacao/devolucao-automatica";
import { avisarHandoffParado } from "@/lib/escalacao/aviso-de-handoff-parado";
import { devolverAtendimentoAoAgente } from "@/lib/escalacao/retomada";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { recursoOcioso } from "@/lib/cron/piso-ocioso";

export const dynamic = "force-dynamic";

/** Teto de conversas lidas por rodada; o que sobrar entra na próxima. */
const SCAN_LIMIT = 500;

/** Quem age é o produto, não uma pessoa — `emitLeadActivity` grava como sistema. */
const ATOR_DO_CRON = { type: "webhook_source", id: "cron:handoff-devolucao" } as const;

export interface DevolucaoResultado {
  organizacoes: number;
  examinadas: number;
  devolvidas: number;
  falhas: number;
}

/**
 * As organizações com prazo em vigor. NÃO há predicado no banco de propósito:
 * o padrão é 1 h para quem nunca configurou, então a chave AUSENTE tem de
 * chegar aqui — um `.not(..., "is", null)` cortaria justamente ela, e a
 * organização sumiria da varredura sem log e sem auditoria. O filtro é feito
 * em memória por `lerPrazoDeDevolucaoMinutos`: ausente vira 1 h, `null`
 * explícito e fora da faixa ficam de fora.
 */
async function prazosPorOrganizacao(admin: SupabaseClient): Promise<Map<string, number>> {
  const { data, error } = await admin.from("organizations").select("id, settings");
  if (error) throw new Error(`organizations: ${error.message}`);
  const prazos = new Map<string, number>();
  for (const row of (data ?? []) as Array<{ id: string; settings: unknown }>) {
    const minutos = lerPrazoDeDevolucaoMinutos(row.settings);
    if (minutos !== null) prazos.set(row.id, minutos);
  }
  return prazos;
}

/**
 * Os prazos PRÓPRIOS dos números (`channel_routing_policies`), por
 * `channel_session_id`. Vencem o prazo da organização na avaliação. Valor
 * inválido é ignorado — cai no prazo da organização — e `null` é "sem prazo
 * próprio", não "desligado".
 */
async function prazosPorCanal(
  admin: SupabaseClient,
  orgIds: string[],
): Promise<Map<string, number>> {
  const { data, error } = await admin
    .from("channel_routing_policies")
    .select("channel_session_id, handoff_return_after_minutes")
    .in("organization_id", orgIds)
    .not("handoff_return_after_minutes", "is", null);
  if (error) throw new Error(`channel_routing_policies: ${error.message}`);
  const prazos = new Map<string, number>();
  for (const row of (data ?? []) as Array<{
    channel_session_id: string | null;
    handoff_return_after_minutes: unknown;
  }>) {
    const minutos = prazoDoNumeroValido(row.handoff_return_after_minutes);
    if (row.channel_session_id && minutos !== null) prazos.set(row.channel_session_id, minutos);
  }
  return prazos;
}

/**
 * Sessões em que existe quem atenda: agente com versão publicada apontando
 * para a sessão, ou roteador ativo nela. Espelha o portão do drain
 * (`lib/agent-engine/edge/crm/drain.ts`) — devolver onde ninguém atende tira
 * a conversa da fila humana e a deixa muda.
 */
async function sessoesComAgente(
  admin: SupabaseClient,
  orgIds: string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const add = (org: string, sessao: string | null) => {
    if (!sessao) return;
    const s = out.get(org) ?? new Set<string>();
    s.add(sessao);
    out.set(org, s);
  };

  const { data: agentes, error: erroAgentes } = await admin
    .from("ai_agents")
    .select("organization_id, published_version_id, ai_agent_versions!ai_agents_published_version_id_fkey(channel_session_id, status)")
    .in("organization_id", orgIds)
    .is("archived_at", null)
    .not("published_version_id", "is", null);
  if (erroAgentes) throw new Error(`ai_agents: ${erroAgentes.message}`);
  type Versao = { channel_session_id: string | null; status: string };
  // O embed por FK many-to-one volta como OBJETO em runtime, mas os tipos
  // gerados o declaram como lista — o dispatcher normaliza do mesmo jeito.
  for (const a of (agentes ?? []) as unknown as Array<{
    organization_id: string;
    ai_agent_versions: Versao | Versao[] | null;
  }>) {
    const v = Array.isArray(a.ai_agent_versions) ? (a.ai_agent_versions[0] ?? null) : a.ai_agent_versions;
    if (v && v.status === "published") add(a.organization_id, v.channel_session_id);
  }

  const { data: roteadores, error: erroRoteadores } = await admin
    .from("ai_routers")
    .select("organization_id, channel_session_id")
    .in("organization_id", orgIds)
    .eq("is_active", true);
  if (erroRoteadores) throw new Error(`ai_routers: ${erroRoteadores.message}`);
  for (const r of (roteadores ?? []) as Array<{ organization_id: string; channel_session_id: string | null }>) {
    add(r.organization_id, r.channel_session_id);
  }
  return out;
}

export async function devolverHandoffsVencidos(
  admin: SupabaseClient,
  requestId: string,
  agora: Date = new Date(),
): Promise<DevolucaoResultado> {
  const prazoPorOrg = await prazosPorOrganizacao(admin);
  if (prazoPorOrg.size === 0) return { organizacoes: 0, examinadas: 0, devolvidas: 0, falhas: 0 };
  const orgIds = [...prazoPorOrg.keys()];

  const { data, error } = await admin
    .from("conversations")
    .select(
      "id, organization_id, channel_session_id, status, assignee_kind, assigned_to_user_id, assigned_at, bot_silenced_until, last_handoff_at, last_outbound_at, status_changed_at, metadata, contato_trava_humano",
    )
    .in("organization_id", orgIds)
    .in("status", ["open", "pending", "claimed", "ai_handling"])
    // Grupo de WhatsApp é sempre de humano: o automático nunca o atende, então
    // "devolver ao agente" tiraria o grupo da fila humana sem ninguém responder.
    .eq("is_group", false)
    .or("bot_silenced_until.eq.infinity,assignee_kind.eq.user,assigned_to_user_id.not.is.null")
    .limit(SCAN_LIMIT);
  if (error) throw new Error(`conversations: ${error.message}`);
  const conversas = (data ?? []) as ConversaEmHandoff[];

  const vencidas = selecionarVencidas(conversas, {
    prazoPorOrg,
    prazoPorCanal: await prazosPorCanal(admin, orgIds),
    sessoesComAgente: await sessoesComAgente(admin, orgIds),
    agoraMs: agora.getTime(),
  });

  let devolvidas = 0;
  let falhas = 0;
  for (const { conversa, minutos } of vencidas) {
    const r = await devolverAtendimentoAoAgente(
      { supabase: admin, organizationId: conversa.organization_id, actor: ATOR_DO_CRON, requestId },
      {
        conversationId: conversa.id,
        origem: { automatica: { minutos } },
        // A decisão foi tomada sobre a leitura da varredura. Quem assumiu ou
        // respondeu desde então ganha: a função recusa sob o lock da linha.
        expectedAssignee: conversa.assigned_to_user_id,
        semSinalHumanoDesde: new Date(agora.getTime() - minutos * 60_000).toISOString(),
      },
    );
    if (r.ok) {
      devolvidas++;
      // O dono precisa saber que a conversa ficou parada o prazo inteiro sem
      // ninguém da equipe responder — é o aviso que impede o próximo caso de
      // ficar dias mudo sem ninguém saber. Nunca lança: sem ele a devolução
      // continua valendo.
      const sinal = ultimoSinalHumanoMs(conversa);
      await avisarHandoffParado(admin, {
        organizationId: conversa.organization_id,
        conversationId: conversa.id,
        minutosParado:
          sinal === null ? minutos : Math.floor((agora.getTime() - sinal) / 60_000),
        prazoMinutos: minutos,
      });
      continue;
    }
    // `assignment_conflict` SEM `detalhe` é corrida: a conversa mudou de dono ou
    // recebeu sinal humano depois da varredura (a precondição recusou, ou o
    // UPDATE casou 0 linhas) — a pessoa ganhou, e é o desfecho certo. Erro de
    // banco (release que falhou, erro no UPDATE, erro ao limpar `force_human`)
    // carrega a mensagem em `detalhe`. O discriminador é esse, e é o próprio
    // `retomada.ts` que o produz.
    //
    // Engolir todos escondia defeito real com cara de disputa benigna: a
    // rodada reportava `falhas: 0` sem auditar nada enquanto o banco recusava
    // a devolução.
    if (r.erro === "assignment_conflict" && r.detalhe === undefined) continue;
    // Recusa ESPERADA, não falha (issue 2379): o contato está marcado "sempre
    // atendimento humano" (`contacts.ai_opt_out`) e é exatamente isto que a
    // devolução automática não pode desfazer. Contar como `falhas` faria o
    // cron reclamar a cada tick para sempre sobre um estado que a operação
    // pediu; não registrar nada esconderia a recusa — então ela vira linha de
    // log próprio e o shape do retorno fica igual.
    if (r.erro === "trava_humana_ativa") {
      // Trava manual/durável (`infinity`/`force_human`) nunca vence por prazo:
      // recusa esperada da corrida, não falha da rodada.
      logger.info("[handoff-devolucao] devolução recusada: trava humana ativa", {
        conversation_id: conversa.id,
        organization_id: conversa.organization_id,
        requestId,
      });
      continue;
    }
    if (r.erro === "contato_sempre_humano") {
      logger.info("[handoff-devolucao] devolução recusada: contato é sempre atendimento humano", {
        conversation_id: conversa.id,
        organization_id: conversa.organization_id,
        requestId,
      });
      continue;
    }
    falhas++;
    logger.error("[handoff-devolucao] devolução falhou", {
      conversation_id: conversa.id,
      organization_id: conversa.organization_id,
      erro: r.erro,
      detalhe: r.detalhe,
      requestId,
    });
  }

  return { organizacoes: prazoPorOrg.size, examinadas: conversas.length, devolvidas, falhas };
}

/**
 * O QUE RODA DEPOIS DO PORTÃO DO PISO OCIOSO (#3773), na ordem do arquivo.
 *
 * O portão abaixo é saída antecipada da ROTA INTEIRA: em instalação ociosa a
 * rota sai antes de tudo isto. `tests/unit/cron-passa-pelo-portao.test.ts` lê o
 * AST deste arquivo e reprova quando o que está de fato abaixo do portão diverge
 * desta lista — passo novo que não roda na instalação parada não pode nascer
 * sem alguém ver.
 */
const PASSOS_DEPOIS_DO_PORTAO = [
  "let resultado",
  "try",
  "if (resultado.devolvidas > 0 || resultado.falhas > 0)",
  "return",
] as const;
void PASSOS_DEPOIS_DO_PORTAO;

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();

  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  // O PISO OCIOSO (#3731): Sem conversa em atendimento humano não há handoff para devolver.
  // A saída vem antes de qualquer consulta da rodada, e o portão responde de um
  // retrato em memória (`lib/cron/piso-ocioso.ts`): esta rota ia ao PostgREST a
  // cada batida só para descobrir que a fila está vazia.
  if (await recursoOcioso("devolucao_de_handoff")) return ok({ pulado: "recurso_ocioso" }, { requestId });

  let resultado: DevolucaoResultado;
  try {
    resultado = await devolverHandoffsVencidos(createAdminClient(), requestId);
  } catch (err) {
    logger.error("[handoff-devolucao] varredura falhou", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
    return fail("internal_error", "Failed to scan conversations.", 500, { requestId });
  }

  // Cada devolução já audita por conversa (`ai.reactivated_by_agent`, dentro da
  // função compartilhada). A linha da rodada existe para dizer que foi o prazo,
  // e só quando houve rodada com efeito.
  if (resultado.devolvidas > 0 || resultado.falhas > 0) {
    void audit({
      action: "conversation.handoff_auto_return_run",
      organizationId: null,
      bypassedRls: true,
      metadata: { ...resultado },
      requestId,
    });
  }

  return ok(resultado, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
