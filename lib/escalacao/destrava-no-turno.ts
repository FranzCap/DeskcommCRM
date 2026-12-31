/**
 * O DESTRAVE NO TURNO — a mensagem que chega depois do prazo não espera o cron.
 *
 * O cron `handoff-devolucao` roda a cada 5 min, e é ele que devolve a conversa
 * parada ao agente. Mas a mensagem do cliente não espera 5 min: ela chega, o
 * turno abre, a guarda de handoff (`isLeadInHandoff`) pula o turno — e a
 * mensagem que já chegou fica sem resposta até o cron passar. O buraco é de
 * até 5 min, e é justamente a mensagem que prova que o cliente ainda está ali.
 *
 * Por isso a guarda, antes de pular, tenta destravar: se o handoff já venceu
 * (regra pura em `devolucao-automatica.ts`, a MESMA do cron), devolve a
 * conversa pela MESMA função (`devolverAtendimentoAoAgente`) e o turno segue
 * — a mensagem é respondida agora. Se não venceu, ou se a devolução for
 * recusada (um humano assumiu no meio-tempo, o contato é "sempre humano"),
 * o turno é pulado como antes.
 *
 * Não tem regra própria: lê quem venceu com `avaliarDevolucao` e devolve com
 * `devolverAtendimentoAoAgente`. A única diferença para o cron é QUANDO roda
 * (na chegada da mensagem, não na varredura) e QUEM chama (o turno, não a
 * rota). O `devolver` é injetável só para teste — produção usa o default do
 * turno, que amarra o client de admin, a organização e o ator.
 *
 * Pode LANÇAR em erro de leitura do banco: quem chama (a guarda do turno)
 * trata como "não destravou" e pula o turno como antes — o cron de 5 em 5 min
 * continua sendo a rede de segurança. Esconder o erro aqui transformaria
 * falha de banco em silêncio, que é o defeito que este arquivo conserta.
 */
import {
  avaliarDevolucao,
  lerPrazoDeDevolucaoMinutos,
  prazoDoNumeroValido,
  ultimoSinalHumanoMs,
  type ConversaEmHandoff,
  type MotivoDeNaoDevolver,
} from "@/lib/escalacao/devolucao-automatica";
import type { Queryable } from "@/lib/agent-engine/queue/queue";

/**
 * A devolução que o turno chama — a assinatura de `devolverAtendimentoAoAgente`
 * com as dependências já amarradas (client, organização, ator). O turno passa o
 * default; o teste passa um dublê que registra a chamada.
 */
export type DevolverHandoffVencido = (input: {
  conversationId: string;
  origem: { automatica: { minutos: number } };
  expectedAssignee: string | null;
  semSinalHumanoDesde: string;
}) => Promise<{ ok: boolean; erro?: string }>;

export type MotivoSemDestrave = MotivoDeNaoDevolver | "sem_conversa" | "devolucao_recusada";

export type ResultadoDoDestrave =
  | { destravou: true; minutos: number; minutosParado: number }
  | { destravou: false; motivo: MotivoSemDestrave };

const COLUNAS_DA_CONVERSA =
  "id, organization_id, channel_session_id, status, assignee_kind, assigned_to_user_id, assigned_at, bot_silenced_until, last_handoff_at, last_outbound_at, status_changed_at, metadata, contato_trava_humano";

export async function tentarDestravarHandoffVencido(
  db: Queryable,
  input: {
    organizationId: string;
    conversationId: string | null;
    agoraMs: number;
    devolver: DevolverHandoffVencido;
  },
): Promise<ResultadoDoDestrave> {
  if (!input.conversationId) return { destravou: false, motivo: "sem_conversa" };

  const { rows: linhas } = await db.query<ConversaEmHandoff>(
    `select ${COLUNAS_DA_CONVERSA} from conversations where organization_id = $1 and id = $2`,
    [input.organizationId, input.conversationId],
  );
  const conversa = linhas[0];
  if (!conversa) return { destravou: false, motivo: "sem_conversa" };

  const { rows: orgs } = await db.query<{ settings: unknown }>(
    `select settings from organizations where id = $1`,
    [input.organizationId],
  );
  const prazoDaOrg = lerPrazoDeDevolucaoMinutos(orgs[0]?.settings);

  let prazoDoNumero: number | null = null;
  if (conversa.channel_session_id) {
    const { rows: politicas } = await db.query<{ handoff_return_after_minutes: unknown }>(
      `select handoff_return_after_minutes from channel_routing_policies
        where organization_id = $1 and channel_session_id = $2`,
      [input.organizationId, conversa.channel_session_id],
    );
    prazoDoNumero = prazoDoNumeroValido(politicas[0]?.handoff_return_after_minutes);
  }

  // Sessão com quem atenda: agente com versão publicada apontando para ela, ou
  // roteador ativo nela. Espelha o portão do cron (`sessoesComAgente`) — sem
  // isso, devolver tira a conversa da fila humana e a deixa muda.
  const sessoesComAgente = new Map<string, ReadonlySet<string>>();
  if (conversa.channel_session_id) {
    const { rows: comAgente } = await db.query<{ existe: number }>(
      `select 1 as existe from ai_agents a
          join ai_agent_versions v on v.id = a.published_version_id
         where a.organization_id = $1 and v.channel_session_id = $2
           and v.status = 'published' and a.archived_at is null
        union all
        select 1 as existe from ai_routers
         where organization_id = $1 and channel_session_id = $2 and is_active = true
         limit 1`,
      [input.organizationId, conversa.channel_session_id],
    );
    if (comAgente.length > 0) {
      sessoesComAgente.set(input.organizationId, new Set([conversa.channel_session_id]));
    }
  }

  const prazoPorOrg = new Map<string, number>();
  if (prazoDaOrg !== null) prazoPorOrg.set(input.organizationId, prazoDaOrg);
  const prazoPorCanal = new Map<string, number>();
  if (prazoDoNumero !== null && conversa.channel_session_id) {
    prazoPorCanal.set(conversa.channel_session_id, prazoDoNumero);
  }

  const avaliacao = avaliarDevolucao(conversa, {
    prazoPorOrg,
    prazoPorCanal,
    sessoesComAgente,
    agoraMs: input.agoraMs,
  });
  if (!avaliacao.devolver) return { destravou: false, motivo: avaliacao.motivo };

  const sinal = ultimoSinalHumanoMs(conversa);
  // `avaliarDevolucao` já recusou `sem_relogio` acima — se chegou aqui, há sinal.
  const minutosParado = sinal === null ? 0 : Math.floor((input.agoraMs - sinal) / 60_000);
  const resultado = await input.devolver({
    conversationId: conversa.id,
    origem: { automatica: { minutos: avaliacao.minutos } },
    // A decisão foi tomada sobre a leitura de agora. Quem assumiu ou respondeu
    // desde então ganha: a função recusa sob o lock da linha (mesmo contrato
    // do cron).
    expectedAssignee: conversa.assigned_to_user_id,
    semSinalHumanoDesde: new Date(input.agoraMs - avaliacao.minutos * 60_000).toISOString(),
  });
  if (!resultado.ok) return { destravou: false, motivo: "devolucao_recusada" };
  return { destravou: true, minutos: avaliacao.minutos, minutosParado };
}
