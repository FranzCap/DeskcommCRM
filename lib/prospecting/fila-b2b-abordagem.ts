/**
 * A ABORDAGEM ESCRITA PELO AGENTE NA HORA DO ENVIO (rewire, 03/dez/2026).
 *
 * Antes, a fila mandava sozinha um texto fixo sem chamar o agente — e o
 * agente só entrava quando alguém respondia. Agora a fila continua dona de
 * tempo/ordem/ritmo, e quem escreve a mensagem é o agente, na hora, com os
 * dados da empresa: uma chamada de modelo por envio, com o system_prompt da
 * versão PUBLICADA do agente da origem (SDR para site, B2B para hunter).
 *
 * ─── A mesma receita dos irmãos auxiliares ───────────────────────────────
 *
 * `decisao-de-acao.ts` e `draft-reply.ts`: pool da instalação, config da org,
 * SEM tools e SEM `maxSteps` — `result.text` vem pronto, e quem envia é a
 * fila, nunca o modelo. O ponto de custo é o default (`agent_turn`): o gasto
 * é o trabalho do turno do agente, e `llm_calls.agent_id` recebe o agente
 * que escreveu — sem ponto novo no registro.
 *
 * ─── O que NUNCA sai daqui ────────────────────────────────────────────────
 *
 * - Link: o roteiro só libera o link no Estado 4 (SDR), após autorização do
 *   cliente. O `site_url` entra no brief como CONTEXTO do agente, e o texto
 *   gerado passa por `validarTextoDaAbordagem`, que tira qualquer URL que o
 *   modelo tenha vazado. Mensagem sem link não é defeito — é o roteiro.
 * - Texto fixo: se o modelo falhar, NADA é enviado (o item volta para
 *   pending com `modelo_indisponivel`). O fallback genérico que existia aqui
 *   antes morreu com o rewire — mandar texto fixo "para não perder o envio"
 *   seria voltar ao defeito que o usuário mandou corrigir.
 */
import type pg from "pg";
import type { ModelMessage } from "ai";

import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { nomeDoContato } from "@/lib/contacts/rotulo-do-contato";
import { loadPublishedAgentConfigById } from "@/lib/agent-engine/agent/agent-config";
import {
  aplicarConfigDoTenantAoPrompt,
  carregarCopiaDoTenant,
  MARCADOR_BLOCO_DO_TENANT,
} from "@/lib/prospecting/tenant-config-fralib";
import {
  llmEdgeConfigFromEnv,
  runModelCall,
} from "@/lib/agent-engine/edge/llm/run-model-call";
import type { FinalidadeFilaB2B } from "./fila-b2b-regras";

/**
 * Teto de saída da abordagem: é 1–2 frases, não texto. Sem teto, um modelo
 * em modo de raciocínio gasta o orçamento da org para escrever o que ninguém
 * pediu — o mesmo motivo do `TETO_DE_SAIDA` de `decisao-de-acao.ts`.
 */
const TETO_DE_SAIDA = 300;
/** Trava de comprimento do texto gerado: acima disso, corta (o roteiro pede 20–45 palavras). */
const TETO_DE_CARACTERES = 1000;

export interface DadosDoLeadParaAbordagem {
  nomeEmpresa: string | null;
  cidade: string | null;
  estado: string | null;
}

export interface GerarAbordagemInput {
  organizationId: string;
  agentId: string;
  contactId: string | null;
  leadId: string;
  finalidade: FinalidadeFilaB2B;
  siteUrl: string | null;
  /** Texto da primeira mensagem — só no follow-up, para o agente não repetir. */
  primeiraMensagem?: string | null;
  /** Dias entre a abordagem e este follow-up (knob da campanha, default 2). */
  diasDesdeAbordagem?: number;
  requestId: string;
}

export type GerarAbordagemResult =
  | { ok: true; texto: string }
  | { ok: false; reason: "sem_agente_publicado" | "modelo_indisponivel" | "vazio" };

/**
 * Lê o mínimo do lead para o brief: nome da empresa (contato, senão o título
 * do lead), cidade/estado (contato, quando houver). Sem isso o agente
 * escreveria no escuro — e texto no escuro é texto genérico.
 *
 * O nome vem do resolvedor central `nomeDoContato` — o nome ESCOLHIDO no CRM
 * (`name`) vence o nome do perfil do WhatsApp (`display_name`), e identificador
 * técnico nunca vira nome (issue #906). A cadeia NÃO é remontada aqui: a cerca
 * de `rotulo-do-contato` reprova qualquer cópia nova do fallback à mão.
 */
export async function lerDadosDoLeadParaAbordagem(
  pool: pg.Pool,
  organizationId: string,
  contactId: string | null,
  leadId: string,
): Promise<DadosDoLeadParaAbordagem> {
  const vazio: DadosDoLeadParaAbordagem = { nomeEmpresa: null, cidade: null, estado: null };
  try {
    const [contato, lead] = await Promise.all([
      contactId
        ? pool.query<{ name: string | null; display_name: string | null; city: string | null; state: string | null }>(
            `SELECT name, display_name, city, state FROM public.contacts
              WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [organizationId, contactId],
          )
        : Promise.resolve({ rows: [] }),
      pool.query<{ title: string | null }>(
        `SELECT title FROM public.crm_leads
          WHERE organization_id = $1 AND id = $2 LIMIT 1`,
        [organizationId, leadId],
      ),
    ]);
    const c = contato.rows[0];
    const l = lead.rows[0];
    return {
      nomeEmpresa: (nomeDoContato(c) ?? l?.title?.trim()) || null,
      cidade: c?.city?.trim() || null,
      estado: c?.state?.trim() || null,
    };
  } catch (err) {
    // O brief sem nome ainda escreve uma abordagem (o agente usa o roteiro);
    // o que não pode acontecer é a leitura derrubar o envio.
    logger.warn("[fila-b2b] leitura dos dados do lead falhou; brief sem nome", {
      organization_id: organizationId,
      lead_id: leadId,
      error: err instanceof Error ? err.message : String(err),
    });
    return vazio;
  }
}

function montarBriefDaAbordagem(
  input: GerarAbordagemInput,
  dados: DadosDoLeadParaAbordagem,
): string {
  const linhas = [
    "[BRIEF DA ABORDAGEM]",
    `Empresa: ${dados.nomeEmpresa ?? "(nome não registrado)"}`,
  ];
  if (dados.cidade) linhas.push(`Cidade: ${dados.cidade}${dados.estado ? `/${dados.estado}` : ""}`);
  if (input.finalidade === "followup") {
    const dias =
      Number.isInteger(input.diasDesdeAbordagem) && (input.diasDesdeAbordagem ?? 0) >= 1
        ? input.diasDesdeAbordagem
        : 2;
    linhas.push(
      `Esta é a SEGUNDA mensagem (follow-up), ${dias} ${dias === 1 ? "dia" : "dias"} após a primeira, e a empresa ainda não respondeu.`,
    );
    if (input.primeiraMensagem) {
      linhas.push(`Primeira mensagem enviada: "${input.primeiraMensagem}"`);
    }
    linhas.push(
      "Escreva a próxima mensagem do roteiro, trazendo um elemento novo, sem repetir a primeira.",
    );
  } else if (input.siteUrl) {
    linhas.push("Origem: site_gerado — o site desta empresa já está pronto e publicado.");
    linhas.push(`Site (CONTEXTO SEU — NÃO ESCREVA O LINK NA MENSAGEM): ${input.siteUrl}`);
    linhas.push("Escreva a primeira mensagem seguindo o Estado 0 do seu roteiro.");
  } else {
    linhas.push("Origem: hunter_b2b — agência ou freelancer de marketing que ainda não conhece a FraLib.");
    linhas.push("Escreva a primeira mensagem seguindo o Momento 1 do seu roteiro.");
  }
  return linhas.join("\n");
}

/**
 * Tira do texto gerado o que o roteiro proíbe: URL (o link só sai no Estado 4,
 * após autorização) e aspas de embrulho. Devolve `null` quando não sobra
 * mensagem — e aí nada é enviado.
 */
export function validarTextoDaAbordagem(texto: string, siteUrl: string | null): string | null {
  let limpo = texto.trim();
  // Uma camada de aspas de embrulho ("...") some; o resto do texto fica.
  if (limpo.length >= 2 && limpo.startsWith('"') && limpo.endsWith('"')) {
    limpo = limpo.slice(1, -1).trim();
  }
  if (siteUrl) limpo = limpo.split(siteUrl).join("").trim();
  limpo = limpo.replace(/https?:\/\/\S+/gi, "").trim();
  limpo = limpo.replace(/\s+/g, " ").trim();
  if (limpo === "") return null;
  if (limpo.length > TETO_DE_CARACTERES) {
    limpo = limpo.slice(0, TETO_DE_CARACTERES).trim();
  }
  return limpo;
}

export async function gerarAbordagemDaFila(
  pool: pg.Pool,
  input: GerarAbordagemInput,
): Promise<GerarAbordagemResult> {
  const agent = await loadPublishedAgentConfigById(pool, input.organizationId, input.agentId);
  if (agent === null) {
    logger.warn("[fila-b2b] agente da origem sem versão publicada; abordagem não gerada", {
      organization_id: input.organizationId,
      agent_id: input.agentId,
      lead_id: input.leadId,
      request_id: input.requestId,
    });
    return { ok: false, reason: "sem_agente_publicado" };
  }

  const dados = await lerDadosDoLeadParaAbordagem(pool, input.organizationId, input.contactId, input.leadId);

  // O bloco "CONFIGURACAO DO TENANT" e o nome template já vêm aplicados pelo
  // `loadPublishedAgentConfigById` — aqui só entra quando o loader não os
  // trouxe (config dublada em teste, chamador futuro), pela MESMA função
  // (`aplicarConfigDoTenantAoPrompt`): o marcador impede duplicar e a
  // substituição do nome é idempotente. Sem cópia, com a flag desligada ou
  // com `base_mode native`, nada muda. Fail-safe: a leitura nunca derruba o
  // envio.
  let systemPrompt = agent.systemPrompt;
  if (!systemPrompt.includes(MARCADOR_BLOCO_DO_TENANT)) {
    try {
      systemPrompt = aplicarConfigDoTenantAoPrompt(
        systemPrompt,
        await carregarCopiaDoTenant(pool, input.organizationId),
      );
    } catch {
      // Sem bloco, o prompt publicado segue valendo.
    }
  }

  const system =
    `${systemPrompt}\n\n` +
    "[MODO ABORDAGEM DA FILA] Você está escrevendo UMA mensagem de WhatsApp para ESTA empresa, " +
    "para envio imediato. Gere só o texto da mensagem, sem aspas nem comentários. " +
    "NUNCA inclua link, URL ou endereço de site — o link só sai depois, quando o cliente autorizar. " +
    "Escreva uma mensagem nova, própria para ESTA empresa (use o nome dela quando couber); " +
    "nada de texto genérico que serviria para qualquer empresa. " +
    "1 a 2 frases curtas, no máximo uma pergunta por vez, no seu tom.";

  const messages: ModelMessage[] = [{ role: "user", content: montarBriefDaAbordagem(input, dados) }];

  let texto: string;
  try {
    const cfg = llmEdgeConfigFromEnv(env);
    const { result } = await runModelCall(pool, cfg, {
      tenantId: input.organizationId,
      leadId: input.contactId ?? input.leadId,
      jobId: null,
      agentId: input.agentId,
      system,
      messages,
      model: agent.model,
      llmOverride: { provider: agent.provider, credentialId: agent.credentialId },
      maxOutputTokens: TETO_DE_SAIDA,
    });
    texto = result.text ?? "";
  } catch (err) {
    // Modelo fora do ar, orçamento estourado, timeout: o item volta para
    // pending (o tick decide o próximo horário). NUNCA cai para texto fixo.
    logger.warn("[fila-b2b] modelo indisponível para escrever a abordagem", {
      organization_id: input.organizationId,
      agent_id: input.agentId,
      lead_id: input.leadId,
      request_id: input.requestId,
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    });
    return { ok: false, reason: "modelo_indisponivel" };
  }

  const valido = validarTextoDaAbordagem(texto, input.siteUrl);
  if (valido === null) return { ok: false, reason: "vazio" };
  return { ok: true, texto: valido };
}
