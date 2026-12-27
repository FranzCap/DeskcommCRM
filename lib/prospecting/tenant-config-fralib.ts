/**
 * LIGAÇÃO ADMIN FRALIB → AGENTE DESKCOMM → FILA B2B (dez/2026).
 *
 * O admin da FraLib (tela Agentes / CONTROLE DO SDR) é a fonte da config do
 * tenant; o CRM guarda UMA CÓPIA por tenant (`fralib_tenant_settings`, escrita
 * pelo endpoint de sync autenticado ou pelo evento `sdr_config_updated` do
 * webhook de entrada) e lê a cópia — nunca o banco da FraLib direto. Sem
 * cópia ou com a flag `ativo` desligada, o comportamento é o NATIVO
 * (tudo como hoje). Com `base_mode native` também é nativo, EXCETO o
 * aprendizado aprovado pelo tenant, que sempre entra no prompt.
 *
 * O que vive aqui:
 *  - o schema do payload de sync (Zod) e a cópia normalizada por tenant;
 *  - o bloco "CONFIGURACAO DO TENANT" anexado ao system_prompt publicado,
 *    e o template do nome (`aplicarConfigDoTenantAoPrompt`: o "Franz" fixo
 *    do prompt base vira o `agent_name` da cópia);
 *  - o mapa `response_mode` → janela de resposta (o seletor do admin);
 *  - a conversão dos dias bloqueados (Python seg=0..dom=6) para os dias da
 *    prospecção (JS dom=0..sáb=6) e os knobs da fila lidos de `channel_knobs`.
 *
 * Fail-closed em todo lugar: cópia ausente, inválida, ilegível ou com a
 * flag desligada = nativo; tenant sem fonte de fila = nada aplicado. Nada
 * aqui afrouxa as guardas do CRM: os gatilhos de handoff do admin SOMAM-SE
 * à denylist e à guarda de robô — a palavra comum é filtrada na keyword E
 * no texto do bloco, pela MESMA lista.
 */
import type pg from "pg";

import { PALAVRAS_COMUNS_SEM_FORCA_DE_HANDOFF } from "@/lib/agent-engine/agent/palavras-comuns-sem-forca-de-handoff";
import { logger } from "@/lib/logger";
import {
  lerExperimentoSdr,
  type ExperimentoSdr,
} from "./experimento-sdr";
import { z } from "zod";

/** Modos de resposta do seletor "Responder mensagens recebidas" do admin. */
export const MODOS_DE_RESPOSTA = ["always", "same_as_outbound", "never", "no_reply"] as const;
export type ModoDeResposta = (typeof MODOS_DE_RESPOSTA)[number];

/**
 * O seletor do admin só tem DUAS opções hoje (`admin.html`, `config.js`):
 * `always` ("Sempre, 24/7") e `same_as_outbound` ("Mesmo horario do envio
 * ativo"). `never` NÃO existe na tela — é aceito aqui de forma defensiva para
 * o dia em que a FraLib o acrescentar ("não responder" → segurar para
 * humano); `no_reply` é o alias dele. O mapa opção → comportamento está em
 * `resolverJanelaDeResposta` e no corpo da PR.
 */
export const MODOS_DE_RESPOSTA_DO_SELETOR: readonly ModoDeResposta[] = [
  "always",
  "same_as_outbound",
];

/** Exportados para o evento `sdr_config_updated` (mesma validação do sync). */
export const schemaAgente = z.object({
  agent_name: z.string().trim().min(1).max(40).optional(),
  base_mode: z.enum(["native", "custom"]).optional(),
  response_mode: z.enum(MODOS_DE_RESPOSTA).optional(),
  objective: z.enum(["qualify_only", "sell_until_close", "handoff_only"]).optional(),
  personality: z.string().max(2000).optional(),
  custom_knowledge: z.string().max(20000).optional(),
  learning_rules: z.array(z.string().max(500)).max(100).optional(),
  handoff_triggers: z.array(z.string().max(100)).max(50).optional(),
});

export const schemaSchedule = z.object({
  start_hour: z.number().int().min(0).max(23).optional(),
  end_hour: z.number().int().min(1).max(24).optional(),
  /** Dias bloqueados, convenção Python (`weekday()`: seg=0..dom=6). */
  blocked_days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  /**
   * Responder no domingo: grava SÓ `allow_sunday` (resposta). A prospecção
   * no domingo vem SÓ de `blocked_days` — os dois controles são separados
   * desde dez/2026 (antes, um controle só gravava os dois lados).
   */
  work_sunday: z.boolean().optional(),
});

const schemaQueue = z.object({
  enabled: z.boolean().optional(),
  daily_limit: z.number().int().min(1).max(1000).optional(),
  followup_days: z.number().int().min(1).max(30).optional(),
  throttle_seconds: z.number().int().min(30).max(3600).optional(),
  jitter_seconds: z.number().int().min(0).max(3600).optional(),
});

/** Payload do `POST /api/v1/tenants/[tenantId]/settings/sync`. */
export const schemaSyncFralib = z
  .object({
    tenant_id: z.coerce.number().int().positive(),
    agent: schemaAgente.optional(),
    schedule: schemaSchedule.optional(),
    queue: schemaQueue.optional(),
  })
  .superRefine((valor, ctx) => {
    const inicio = valor.schedule?.start_hour;
    const fim = valor.schedule?.end_hour;
    if (inicio !== undefined && fim !== undefined && fim <= inicio) {
      ctx.addIssue({
        code: "custom",
        path: ["schedule", "end_hour"],
        message: "end_hour precisa ser maior que start_hour",
      });
    }
  });

export type PayloadSyncFralib = z.infer<typeof schemaSyncFralib>;

/** De onde veio a cópia: o endpoint de sync ou o evento do webhook de entrada. */
export type OrigemCopiaTenant = "sync_fralib" | "webhook_sdr_config";

/** A cópia por tenant, como fica guardada em `fralib_tenant_settings.payload`. */
export interface ConfigTenantFralib {
  tenantId: number;
  agent?: PayloadSyncFralib["agent"];
  schedule?: PayloadSyncFralib["schedule"];
  queue?: PayloadSyncFralib["queue"];
  origem: OrigemCopiaTenant;
  updatedAt?: string | null;
}

function configValida(valor: unknown): ConfigTenantFralib | null {
  if (valor === null || typeof valor !== "object") return null;
  const v = valor as Record<string, unknown>;
  if (typeof v.tenantId !== "number" || !Number.isInteger(v.tenantId) || v.tenantId <= 0)
    return null;
  const origem =
    v.origem === "webhook_sdr_config" ? "webhook_sdr_config" : "sync_fralib";
  return {
    tenantId: v.tenantId,
    ...(v.agent !== undefined && typeof v.agent === "object"
      ? { agent: v.agent as ConfigTenantFralib["agent"] }
      : {}),
    ...(v.schedule !== undefined && typeof v.schedule === "object"
      ? { schedule: v.schedule as ConfigTenantFralib["schedule"] }
      : {}),
    ...(v.queue !== undefined && typeof v.queue === "object"
      ? { queue: v.queue as ConfigTenantFralib["queue"] }
      : {}),
    origem,
  };
}

/** Marcador do bloco — quem anexa confere antes, para nunca duplicar. */
export const MARCADOR_BLOCO_DO_TENANT = "CONFIGURACAO DO TENANT";

/**
 * O bloco "CONFIGURACAO DO TENANT", no MESMO padrão do
 * `build_sdr_system_prompt` do legado: nome público, assinatura, objetivo,
 * conhecimento, handoff, personalidade, treino e regras.
 *
 * O nome NÃO vive mais aqui como override: o prompt base publicado vira
 * template (`aplicarConfigDoTenantAoPrompt` substitui o "Franz" fixo pelo
 * `agent_name`); o bloco só reforça o nome com uma linha. O horário salvo
 * vai no bloco SÓ como informação — não altera janela de envio nem de
 * resposta (isso é parte B).
 *
 * Os gatilhos passam pelo MESMO filtro de palavras comuns da denylist: a
 * palavra comum some do texto do bloco (não só da keyword) — um gatilho
 * "para" no texto mandaria o modelo passar a conversa para humano em
 * qualquer frase com "para", que é exatamente o defeito que a denylist
 * existe para impedir.
 *
 * Nativo (`base_mode native`, o padrão de todo tenant) NÃO apaga o
 * aprendizado: erro/acerto/regra APROVADOS pelo tenant no admin são
 * ordem explícita dele e entram no bloco mesmo no nativo — é o que o
 * simulador da FraLib já fazia, e o agente real divergia em silêncio
 * (tenant aprovava, simulador obedecia, WhatsApp ignorava). O nome público também entra no nativo (identidade, JoZem 27/dez/2026).
 * O resto da personalização (objetivo, personalidade, conhecimento, handoff,
 * horário) continua só no `custom`. Nativo sem regra aprovada ou tenant
 * sem cópia → `null` (tudo como hoje).
 */
export function montarBlocoConfiguracaoDoTenant(config: ConfigTenantFralib | null): string | null {
  if (config === null) return null;
  const agente = config.agent;
  if (agente === undefined) return null;
  const nativo = agente.base_mode === "native";
  const linhas: string[] = [`[${MARCADOR_BLOCO_DO_TENANT}]`];
  // Nome é identidade, não regra customizada: vale também no nativo
  // (tenant trocou o nome na tela Agentes sem mudar o modo — JoZem,
  // 27/dez/2026). Objetivo/personalidade/conhecimento seguem só custom.
  const nome = agente.agent_name?.trim();
  if (nome && (!nativo || nome !== "Franz")) {
    linhas.push(
      `Seu nome é ${nome}. Apresente-se só como ${nome}, sem nome de empresa depois do nome, e assine como ${nome}.`,
    );
  }
  if (!nativo && agente.objective) {
    const objetivo: Record<string, string> = {
      qualify_only: "Qualificar o lead e passar para o humano — não tente fechar a venda.",
      sell_until_close: "Vender até fechar: conduzir o lead até a compra.",
      handoff_only: "Apenas acolher e passar para o humano — não conduza a venda.",
    };
    linhas.push(`Objetivo: ${objetivo[agente.objective] ?? agente.objective}.`);
  }
  if (!nativo && agente.personality?.trim()) {
    linhas.push(`Personalidade: ${agente.personality.trim()}`);
  }
  if (!nativo && agente.custom_knowledge?.trim()) {
    linhas.push(
      `Conhecimento próprio do tenant (use para responder dúvidas): ${agente.custom_knowledge.trim()}`,
    );
  }
  const regras = (agente.learning_rules ?? []).map((r) => r.trim()).filter((r) => r !== "");
  if (regras.length > 0) {
    linhas.push("Regras aprendidas e aprovadas pelo tenant:");
    for (const regra of regras) linhas.push(`- ${regra}`);
  }
  const gatilhos = nativo ? [] : gatilhosUteisDeHandoffDoTenant(config);
  if (gatilhos.length > 0) {
    linhas.push(
      `Passe a conversa para um humano quando o lead: ${gatilhos.join("; ")}. Estes gatilhos SOMAM-SE às guardas do CRM — a denylist e a guarda de robô continuam valendo e nunca são afrouxadas por esta config.`,
    );
  }
  const horario = nativo ? null : linhaDoHorarioDoTenant(config.schedule);
  if (horario !== null) linhas.push(horario);
  if (linhas.length === 1) return null;
  return linhas.join("\n");
}

/** Dias bloqueados do admin (Python seg=0..dom=6) em nomes em pt-BR. */
const NOMES_DOS_DIAS_PY: readonly string[] = [
  "segunda",
  "terça",
  "quarta",
  "quinta",
  "sexta",
  "sábado",
  "domingo",
];

/**
 * O horário salvo, SÓ como informação para o modelo — nunca como janela:
 * nada aqui liga ou desliga envio ou resposta (parte B). `null` quando a
 * cópia não traz horário.
 */
export function linhaDoHorarioDoTenant(
  schedule: ConfigTenantFralib["schedule"],
): string | null {
  if (schedule === undefined) return null;
  const inicio = schedule.start_hour;
  const fim = schedule.end_hour;
  const partes: string[] = [];
  if (inicio !== undefined && fim !== undefined) {
    partes.push(`Horário de atendimento configurado pelo tenant: ${inicio}h–${fim}h`);
  }
  const bloqueados = (schedule.blocked_days ?? [])
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .map((d) => NOMES_DOS_DIAS_PY[d] as string);
  if (bloqueados.length > 0) partes.push(`Dias sem atendimento: ${bloqueados.join(", ")}`);
  if (partes.length === 0) return null;
  return `${partes.join(". ")}. (Somente informação — não altera janelas de envio ou resposta.)`;
}

/**
 * Os gatilhos de handoff do admin que SOBREVIVEM ao filtro de palavras
 * comuns — a MESMA lista da denylist. Palavra comum ("para", "pare",
 * "chega", "humano"...) some daqui e da keyword: ela nunca ganha força de
 * handoff, nem no texto do bloco nem na lista do agente.
 */
export function gatilhosUteisDeHandoffDoTenant(config: ConfigTenantFralib | null): string[] {
  if (config === null) return [];
  return (config.agent?.handoff_triggers ?? [])
    .map((g) => g.trim())
    .filter((g) => g !== "" && !PALAVRAS_COMUNS_SEM_FORCA_DE_HANDOFF.includes(g.toLowerCase()));
}

/**
 * Aplica a cópia do tenant ao prompt base publicado, num lugar só (parte A).
 *
 * 1. Template do nome: o "Franz" fixo do prompt base vira o `agent_name` da
 *    cópia ("Você é o {agent_name}"). A substituição é por palavra inteira
 *    (`\bFranz\b`) — o "Franz" da identidade ("Você é o Franz", "(e somente
 *    Franz") vira o nome do tenant, e nada mais muda. Não reescreve o prompt
 *    publicado no banco: só a cópia carregada em memória.
 * 2. Bloco "CONFIGURACAO DO TENANT" anexado ao fim, quando houver o que
 *    customizar.
 *
 * Idempotente: com o marcador do bloco já no prompt, não duplica o bloco
 * nem re-substitui o nome. Sem cópia → prompt como está, EXCETO a
 * apresentação "nome da FraLib", que sai sempre (regra do dono 14/dez,
 * ver `semApresentacaoDaFraLib`). No nativo (`base_mode native`) o nome
 * NÃO é substituído, mas o bloco com as regras aprovadas pelo tenant é
 * anexado (ver `montarBlocoConfiguracaoDoTenant`).
 */
/**
 * Regra do dono (14/dez/2026): apresentação só com o nome — nada de
 * "Franz da FraLib", "Gabriel, da FraLib", "Carlos Roberto aqui da
 * FraLib". O prompt publicado e a memória da org podem trazer a frase
 * antiga; ela é tirada da cópia em memória na carga, para TODOS os
 * tenants, com ou sem cópia e com a flag `ativo` desligada (a flag manda
 * na config do tenant, não nesta regra). Só a apresentação depois de um
 * nome próprio sai: "SDR da FraLib" e "bem-vindo à FraLib" ficam.
 */
export function semApresentacaoDaFraLib(systemPrompt: string): string {
  return systemPrompt
    .replace(
      /\b([A-ZÀ-Ú][a-zà-ú]+(?: [A-ZÀ-Ú][a-zà-ú]+)?)(?:,| aqui|, consultor aqui|, do time|, da equipe)? da FraLib\b/g,
      "$1",
    )
    .replace(
      /\b([A-ZÀ-Ú][a-zà-ú]+(?: [A-ZÀ-Ú][a-zà-ú]+)?) por aqui, da equipe da FraLib\b/g,
      "$1 por aqui",
    );
}

export function aplicarConfigDoTenantAoPrompt(
  systemPrompt: string,
  copia: ConfigTenantFralib | null,
): string {
  const limpo = semApresentacaoDaFraLib(systemPrompt);
  if (copia === null) return limpo;
  if (limpo.includes(MARCADOR_BLOCO_DO_TENANT)) return limpo;
  const agente = copia.agent;
  if (agente === undefined) return limpo;
  let prompt = limpo;
  const nome = agente.agent_name?.trim();
  if (nome && nome !== "Franz" && prompt.includes("Franz")) {
    prompt = prompt.replace(/\bFranz\b/g, nome);
  }
  const bloco = montarBlocoConfiguracaoDoTenant(copia);
  if (bloco !== null) prompt = `${prompt}\n\n${bloco}`;
  return semApresentacaoDaFraLib(prompt);
}

/** Os gatilhos de handoff do admin, crus — quem mescla filtra as palavras comuns. */
export function gatilhosDeHandoffDoTenant(config: ConfigTenantFralib | null): string[] {
  if (config === null) return [];
  return (config.agent?.handoff_triggers ?? []).map((g) => g.trim()).filter((g) => g !== "");
}

type PoolQuery = Pick<pg.Pool, "query">;

/**
 * A cópia do tenant desta organização — UMA ida ao banco: a fonte de fila
 * (`webhook_sources.fila_b2b_tenant_id`) resolve o tenant e a cópia vem junto.
 * Sem fonte, sem cópia, cópia inválida ou flag `ativo` DESLIGADA → `null`
 * (nativo). A flag nasce `false` para todos (migration 9524) e só é ligada
 * por tenant, por ordem do dono — nenhum escritor a liga sozinho. Erro de
 * leitura → `null` com warn: a leitura nunca derruba o turno nem o envio.
 */
export async function carregarCopiaDoTenant(
  pool: PoolQuery,
  organizationId: string,
): Promise<ConfigTenantFralib | null> {
  try {
    const { rows } = await pool.query<{ payload: unknown; ativo: boolean | null }>(
      `SELECT s.payload AS payload, s.ativo AS ativo
         FROM public.webhook_sources w
         JOIN public.fralib_tenant_settings s ON s.tenant_id = w.fila_b2b_tenant_id
        WHERE w.organization_id = $1 AND w.fila_b2b_tenant_id IS NOT NULL
        LIMIT 1`,
      [organizationId],
    );
    const row = rows?.[0];
    if (!row) return null;
    const copia = configValida(row.payload);
    // Fail-closed: linha sem `ativo` (ou `false`) é tenant DESLIGADO para
    // a config customizada — regras/personalidade/horário não valem. O
    // NOME público é exceção: identidade configurada pelo tenant vale
    // sempre, senão quem trocou o nome na tela continua "Franz" para o
    // lead (27/dez/2026). Devolve cópia mínima só com o nome, modo nativo.
    if (row.ativo !== true) {
      const nome = copia?.agent?.agent_name?.trim();
      if (!copia || !nome || nome === "Franz") return null;
      return {
        tenantId: copia.tenantId,
        agent: { agent_name: nome, base_mode: "native" },
        origem: copia.origem,
      };
    }
    return copia;
  } catch (err) {
    logger.warn("[tenant-config-fralib] cópia do tenant ilegível — seguindo com o nativo", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Só o `response_mode` da cópia — `null` quando não há cópia ou não há modo. */
export async function carregarModoDeRespostaDoTenant(
  pool: PoolQuery,
  organizationId: string,
): Promise<ModoDeResposta | null> {
  const copia = await carregarCopiaDoTenant(pool, organizationId);
  const modo = copia?.agent?.response_mode;
  return modo !== undefined && (MODOS_DE_RESPOSTA as readonly string[]).includes(modo)
    ? modo
    : null;
}

/** Tenant (int, id do usuário FraLib) → org + fila + campanha + canal + agente. */
export interface DestinoDaFilaDoTenant {
  organizationId: string;
  campaignId: string | null;
  channelSessionId: string | null;
  agentId: string | null;
}

export async function resolverTenantParaOrg(
  pool: PoolQuery,
  tenantId: number,
): Promise<DestinoDaFilaDoTenant | null> {
  const { rows } = await pool.query<{
    organization_id: string;
    fila_b2b_campaign_id: string | null;
    fila_b2b_channel_session_id: string | null;
    fila_b2b_agent_id: string | null;
  }>(
    `SELECT organization_id, fila_b2b_campaign_id, fila_b2b_channel_session_id, fila_b2b_agent_id
       FROM public.webhook_sources
      WHERE fila_b2b_tenant_id = $1
      ORDER BY created_at ASC
      LIMIT 1`,
    [tenantId],
  );
  const row = rows?.[0];
  if (!row) return null;
  return {
    organizationId: row.organization_id,
    campaignId: row.fila_b2b_campaign_id,
    channelSessionId: row.fila_b2b_channel_session_id,
    agentId: row.fila_b2b_agent_id,
  };
}

/** A janela de RESPOSTA que o `response_mode` manda — ou segurar para humano. */
export type JanelaDeRespostaResolvida =
  { segurarParaHumano: false; inicio: number; fim: number } | { segurarParaHumano: true };

/**
 * Mapa opção → comportamento (o seletor do admin, `config.js`):
 * - `always` → 0–24h, como hoje (resposta o dia todo);
 * - `same_as_outbound` → resposta_start/end = janela de envio do tenant;
 * - `never` (não existe no seletor hoje; defensivo) → segurar para humano.
 * Sem modo (nativo / sem cópia) → `null`: vale o que `channel_knobs` já diz.
 *
 * Domingo NÃO muda aqui: `allowSunday` (de `work_sunday`, "responder no
 * domingo") governa as respostas e `prospeccaoDias` (de `blocked_days`)
 * os envios — dois controles separados desde dez/2026.
 */
export function resolverJanelaDeResposta(
  modo: ModoDeResposta | null | undefined,
  janelaDeEnvio: { inicio: number; fim: number },
): JanelaDeRespostaResolvida | null {
  if (modo === undefined || modo === null) return null;
  if (modo === "always") return { segurarParaHumano: false, inicio: 0, fim: 24 };
  if (modo === "same_as_outbound") {
    return { segurarParaHumano: false, inicio: janelaDeEnvio.inicio, fim: janelaDeEnvio.fim };
  }
  return { segurarParaHumano: true };
}

/**
 * Dias bloqueados do admin (Python seg=0..dom=6) → dias em que a prospecção
 * pode abordar (JS dom=0..sáb=6). SÓ `blocked_days` manda aqui: o domingo
 * entra na prospecção se (e somente se) 6 NÃO estiver bloqueado. O controle
 * "responder no domingo" (`work_sunday`) NÃO afeta esta lista — ele grava
 * só `allow_sunday` (ver `aplicar-sync-fralib`). Payloads antigos, nos
 * quais `work_sunday` derivava de `blocked_days`, dão o mesmo resultado.
 */
export function converterDiasBloqueadosParaProspeccao(
  blockedDays: readonly number[] | undefined,
): number[] {
  const bloqueadosJs = new Set(
    (blockedDays ?? [6])
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      .map((d) => (d + 1) % 7),
  );
  const dias: number[] = [];
  for (let dia = 0; dia <= 6; dia++) {
    if (!bloqueadosJs.has(dia)) dias.push(dia);
  }
  return dias.length > 0 ? dias : [1, 2, 3, 4, 5, 6];
}

// ---------------------------------------------------------------------------
// Knobs da fila — o que o tick lê de `channel_knobs` em vez das constantes
// ---------------------------------------------------------------------------

export interface KnobsDaFila {
  windowStartHour: number;
  windowEndHour: number;
  /** Dias em que a prospecção pode abordar (JS dom=0..sáb=6). */
  prospeccaoDias: number[];
  allowSunday: boolean;
  /** Intervalo mínimo entre envios do mesmo número, em segundos. */
  throttleSeconds: number;
  /** Jitter máximo somado ao throttle, em segundos. */
  jitterSeconds: number;
}

/** Os valores de hoje, quando não há linha em `channel_knobs` — nada muda. */
export const KNOBS_DA_FILA_PADRAO: KnobsDaFila = {
  windowStartHour: 8,
  windowEndHour: 19,
  prospeccaoDias: [1, 2, 3, 4, 5, 6],
  allowSunday: false,
  throttleSeconds: 180,
  jitterSeconds: 60,
};

function inteiroNoIntervalo(valor: unknown, min: number, max: number, padrao: number): number {
  return typeof valor === "number" && Number.isInteger(valor) && valor >= min && valor <= max
    ? valor
    : padrao;
}

function diasValidos(valor: unknown, allowSunday: boolean): number[] {
  if (!Array.isArray(valor)) return allowSunday ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6];
  const dias = [
    ...new Set(
      valor.filter(
        (d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6,
      ),
    ),
  ].sort((a, b) => a - b);
  return dias.length > 0 ? dias : allowSunday ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6];
}

/**
 * Knobs efetivos da fila para este canal: a linha de `channel_knobs` sobre os
 * defaults de hoje. Coluna NULL ou inválida = default — nunca exceção no tick.
 */
export async function carregarKnobsDaFila(
  pool: PoolQuery,
  organizationId: string,
  channelSessionId: string | null,
): Promise<KnobsDaFila> {
  if (!channelSessionId) return { ...KNOBS_DA_FILA_PADRAO };
  try {
    const { rows } = await pool.query<{
      window_start_hour: number | null;
      window_end_hour: number | null;
      prospeccao_dias: number[] | null;
      allow_sunday: boolean | null;
      throttle_ms: number | null;
      jitter_max_ms: number | null;
    }>(
      `SELECT window_start_hour, window_end_hour, prospeccao_dias, allow_sunday,
              throttle_ms, jitter_max_ms
         FROM public.channel_knobs
        WHERE organization_id = $1 AND channel_session_id = $2`,
      [organizationId, channelSessionId],
    );
    const row = rows?.[0];
    if (!row) return { ...KNOBS_DA_FILA_PADRAO };
    const inicio = inteiroNoIntervalo(
      row.window_start_hour,
      0,
      23,
      KNOBS_DA_FILA_PADRAO.windowStartHour,
    );
    const fim = inteiroNoIntervalo(row.window_end_hour, 1, 24, KNOBS_DA_FILA_PADRAO.windowEndHour);
    if (fim <= inicio) {
      return { ...KNOBS_DA_FILA_PADRAO };
    }
    const allowSunday = row.allow_sunday ?? KNOBS_DA_FILA_PADRAO.allowSunday;
    return {
      windowStartHour: inicio,
      windowEndHour: fim,
      prospeccaoDias: diasValidos(row.prospeccao_dias, allowSunday),
      allowSunday,
      throttleSeconds: inteiroNoIntervalo(
        row.throttle_ms === null ? null : Math.floor(row.throttle_ms / 1000),
        30,
        3600,
        KNOBS_DA_FILA_PADRAO.throttleSeconds,
      ),
      jitterSeconds: inteiroNoIntervalo(
        row.jitter_max_ms === null ? null : Math.floor(row.jitter_max_ms / 1000),
        0,
        3600,
        KNOBS_DA_FILA_PADRAO.jitterSeconds,
      ),
    };
  } catch (err) {
    logger.warn("[tenant-config-fralib] knobs da fila ilegíveis — usando os defaults", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...KNOBS_DA_FILA_PADRAO };
  }
}

/**
 * Follow-up em dias: knob da campanha (`config.followup_days`), default 2.
 * Fora de 1..30 ou ilegível = 2 (o valor de hoje).
 */
export async function lerFollowUpDiasDaCampanha(
  pool: PoolQuery,
  organizationId: string,
  campaignId: string | null,
): Promise<number> {
  if (!campaignId) return 2;
  try {
    const { rows } = await pool.query<{ followup_days: string | null }>(
      `SELECT config->>'followup_days' AS followup_days
         FROM public.prospecting_campaigns
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, campaignId],
    );
    const bruto = Number(rows?.[0]?.followup_days ?? 2);
    return Number.isFinite(bruto) && bruto >= 1 && bruto <= 30 ? Math.floor(bruto) : 2;
  } catch {
    return 2;
  }
}

/**
 * Agente da campanha (SDR do tenant, `config.agent_id`) + experimento A/B
 * (`config.experimento_sdr`), numa leitura só. Fail-open: sem campanha ou
 * leitura indisponível, devolve nulos e quem chama cai para o mapa fixo.
 * Nunca lança.
 */
export async function lerConfigAgenteDaCampanha(
  pool: PoolQuery,
  organizationId: string,
  campaignId: string | null,
): Promise<{ agentId: string | null; experimento: ExperimentoSdr | null }> {
  if (!campaignId) return { agentId: null, experimento: null };
  try {
    const { rows } = await pool.query<{ config: Record<string, unknown> | null }>(
      `SELECT config
         FROM public.prospecting_campaigns
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, campaignId],
    );
    const config = rows?.[0]?.config ?? null;
    const agentId =
      typeof config?.agent_id === "string" && config.agent_id.trim()
        ? config.agent_id.trim()
        : null;
    return { agentId, experimento: lerExperimentoSdr(config) };
  } catch {
    return { agentId: null, experimento: null };
  }
}

export async function lerAgenteDaCampanha(
  pool: PoolQuery,
  organizationId: string,
  campaignId: string | null,
): Promise<string | null> {
  return (await lerConfigAgenteDaCampanha(pool, organizationId, campaignId)).agentId;
}

/**
 * Garante o braço B da campanha (clone do SDR com o script de decisão sem
 * risco) pela função do banco — provisiona na primeira abordagem
 * `site_gerado` e religa a config se um start a tiver apagado. Tenant 2
 * fica fora (regra do dono). Fail-open: função ausente/erro = segue só A,
 * nunca derruba o enqueue.
 */
export async function garantirExperimentoSdr(
  pool: PoolQuery,
  organizationId: string,
  campaignId: string | null,
  tenantId: number,
): Promise<ExperimentoSdr | null> {
  if (!campaignId || tenantId === 2) return null;
  try {
    const { rows } = await pool.query<{ experimento: unknown }>(
      `SELECT public.sdr_ab_ensure_org($1, $2, $3) AS experimento`,
      [organizationId, campaignId, tenantId],
    );
    const bruto = rows?.[0]?.experimento;
    return lerExperimentoSdr(
      bruto && typeof bruto === "object" ? { experimento_sdr: bruto } : null,
    );
  } catch {
    return null;
  }
}
