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
import { valorLegivel } from "@/lib/agent-engine/agent/negocio-do-followup";
import { camposDoFunil, camposLiberadosParaIa } from "@/lib/leads/campos-do-funil";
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
import { varianteDoPrompt } from "./experimento-sdr";
import {
  blocoDoAngulo,
  dividirEmBolhas,
  fatosDoBrief,
  gravarEstadoAngulo,
  lerEstadoAngulo,
  linhasDeDadosReais,
  tiposFatoCitados,
  validarMensagemAngulo,
  type ContextoValidacao,
  type EstadoDesfechoAngulo,
  type FatosDoBrief,
  type MotivoValidacao,
} from "./angulo-sdr";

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
  /**
   * Campos do card do lead que o dono do funil marcou "A IA pode ler"
   * (`ia_pode_ler: true`), com o rótulo que a organização deu — na ordem em
   * que o funil os declara. É o MESMO recorte do turno de resposta
   * (`negocio-do-followup.ts`, regra #4669): campo sem a marca, ou chave que
   * o funil não declara, não chega ao modelo. Vazio quando o card não tem
   * nada liberado — o brief segue exatamente como era antes.
   */
  camposDoNegocio: { label: string; valor: string }[];
  /** Fatos conferidos do brief + estado do ângulo (peças 6–8). */
  fatos: FatosDoBrief;
  estadoAngulo: EstadoDesfechoAngulo | null;
  customFields: Record<string, unknown>;
}

export interface IndicacaoParaBrief {
  indicado_por_nome: string;
  empresa: string;
  nome_indicado: string;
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
  /** Indicação (origem contato_indicado): quem passou, de qual empresa, quem foi indicado. */
  indicacao?: IndicacaoParaBrief;
  /** Objetivo do passo de fluxo; o agente escreve, nunca copia. */
  objetivoPasso?: string | null;
  requestId: string;
}

export type GerarAbordagemResult =
  | { ok: true; texto: string; anguloPatch?: Partial<EstadoDesfechoAngulo> }
  | {
      ok: false;
      reason: "sem_agente_publicado" | "modelo_indisponivel" | "vazio" | "validacao" | "sem_nome_agente";
      motivos?: MotivoValidacao[];
    };

/**
 * Lê o mínimo do lead para o brief: nome da empresa (contato, senão o título
 * do lead), cidade/estado (contato, quando houver) e os campos do card do
 * lead que o funil liberou para a IA (`ia_pode_ler: true`).
 *
 * O nome vem do resolvedor central `nomeDoContato` — o nome ESCOLHIDO no CRM
 * (`name`) vence o nome do perfil do WhatsApp (`display_name`), e identificador
 * técnico nunca vira nome (issue #906). A cadeia NÃO é remontada aqui: a cerca
 * de `rotulo-do-contato` reprova qualquer cópia nova do fallback à mão.
 *
 * Os campos do card vêm do PRÓPRIO lead (`crm_leads.custom_fields`) com a
 * declaração do funil dele (`crm_pipelines.settings.fields`) — nunca da config
 * da campanha: a config é injetada em TODOS os turnos da campanha e dado de
 * um lead ali vazaria para os outros leads.
 */
export async function lerDadosDoLeadParaAbordagem(
  pool: pg.Pool,
  organizationId: string,
  contactId: string | null,
  leadId: string,
): Promise<DadosDoLeadParaAbordagem> {
  const vazio: DadosDoLeadParaAbordagem = {
    nomeEmpresa: null,
    cidade: null,
    estado: null,
    camposDoNegocio: [],
    fatos: fatosDoBrief(null),
    estadoAngulo: null,
    customFields: {},
  };
  try {
    const [contato, lead] = await Promise.all([
      contactId
        ? pool.query<{ name: string | null; display_name: string | null; city: string | null; state: string | null; custom_fields: Record<string, unknown> | null }>(
            `SELECT name, display_name, city, state, custom_fields FROM public.contacts
              WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [organizationId, contactId],
          )
        : Promise.resolve({ rows: [] }),
      pool.query<{
        title: string | null;
        custom_fields: Record<string, unknown> | null;
        pipeline_settings: Record<string, unknown> | null;
      }>(
        `SELECT l.title, l.custom_fields, p.settings AS pipeline_settings
           FROM public.crm_leads l
           LEFT JOIN public.crm_pipelines p
             ON p.id = l.pipeline_id AND p.organization_id = l.organization_id
          WHERE l.organization_id = $1 AND l.id = $2 LIMIT 1`,
        [organizationId, leadId],
      ),
    ]);
    const c = contato.rows[0];
    const l = lead.rows[0];
    // CONSERTO DO 0/13 (peça 6): o dado real do lead entra na abertura com a
    // MESMA lista do turno de resposta (`DADOS_REAIS_DO_LEAD`), sem depender
    // de `ia_pode_ler` do funil — em 81/82 o campo não estava liberado e a
    // nota nunca chegava. Campo do funil fora da lista continua exigindo a
    // marca (consentimento #4669); concorrente/tem_site só conferidos.
    const custom = l?.custom_fields ?? {};
    const declarados = camposDoFunil(l?.pipeline_settings);
    const liberados = camposLiberadosParaIa(declarados);
    const chavesLiberadas = new Set(liberados.map((campo) => campo.key));
    const camposDoNegocio: { label: string; valor: string }[] = [];
    for (const campo of liberados) {
      if (campo.key === "concorrente" || campo.key === "tem_site") continue;
      // Nota 0 / 0 avaliações é ausência de dado da fonte, nunca fato citável.
      if (campo.key === "avaliacao" && fatosDoBrief(custom).nota === null) continue;
      if (campo.key === "qtd_avaliacoes" && fatosDoBrief(custom).avaliacoes === null) continue;
      const valor = valorLegivel(campo, custom[campo.key]);
      if (valor !== null) camposDoNegocio.push({ label: campo.label, valor });
    }
    for (const linha of linhasDeDadosReais(custom, chavesLiberadas)) {
      camposDoNegocio.push({ label: linha.label, valor: linha.valor });
    }
    return {
      nomeEmpresa: (nomeDoContato(c) ?? l?.title?.trim()) || null,
      cidade: c?.city?.trim() || null,
      estado: c?.state?.trim() || null,
      camposDoNegocio,
      fatos: { ...fatosDoBrief(custom), empresa: l?.title ?? nomeDoContato(c) },
      // Indicado: estado mora no contato; card da empresa é o fallback.
      estadoAngulo: lerEstadoAngulo(c?.custom_fields ?? {}) ?? lerEstadoAngulo(custom),
      customFields: custom,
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

/**
 * Compõe a indicação para o brief a partir do jsonb gravado no item
 * (`indicacao`: quem passou, em qual conversa e mensagem) + o título do lead
 * (a empresa) + o nome do contato indicado.
 *
 * O `GerarAbordagemInput.indicacao` carrega a forma COMPOSTA — o tick não
 * passa o jsonb cru porque o brief precisa da empresa (título do lead) e do
 * nome do indicado (contato do item), que não estão no jsonb. Sem qualquer
 * um dos três, devolve null e o brief segue pelo ramo normal (o site, quando
 * houver) — o item continua enviável, só sem o contexto da indicação.
 */
export async function comporIndicacaoParaBrief(
  pool: pg.Pool,
  organizationId: string,
  item: { lead_id: string; contact_id: string | null; indicacao: unknown },
): Promise<IndicacaoParaBrief | null> {
  const bruta = (item.indicacao ?? {}) as Record<string, unknown>;
  const indicadoPorNome =
    typeof bruta.indicado_por_nome === "string" ? bruta.indicado_por_nome.trim() : "";
  const nomeIndicadoJsonb =
    typeof bruta.nome_indicado === "string" ? bruta.nome_indicado.trim() : "";
  if (!indicadoPorNome) return null;
  try {
    const [lead, contato] = await Promise.all([
      pool.query<{ title: string | null }>(
        `SELECT title FROM public.crm_leads
          WHERE organization_id = $1 AND id = $2 LIMIT 1`,
        [organizationId, item.lead_id],
      ),
      item.contact_id
        ? pool.query<{ name: string | null; display_name: string | null }>(
            `SELECT name, display_name FROM public.contacts
              WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [organizationId, item.contact_id],
          )
        : Promise.resolve({ rows: [] }),
    ]);
    const empresa = lead.rows[0]?.title?.trim() || "";
    const nomeIndicado = nomeIndicadoJsonb || (nomeDoContato(contato.rows[0]) ?? "");
    if (!empresa) return null;
    return { indicado_por_nome: indicadoPorNome, empresa, nome_indicado: nomeIndicado };
  } catch (err) {
    logger.warn("[fila-b2b] indicacao sem contexto para o brief; segue sem ela", {
      organization_id: organizationId,
      lead_id: item.lead_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function montarBriefDaAbordagem(
  input: GerarAbordagemInput,
  dados: DadosDoLeadParaAbordagem,
  nomeAgente: string | null,
  variante: "A" | "B" = "A",
): string {
  // No item indicado, o contato do item é o INDICADO — o nome dele não é o
  // nome da empresa. A empresa vem da indicação, composta pelo tick.
  const nomeEmpresa = input.indicacao?.empresa ?? dados.nomeEmpresa;
  const linhas = [
    "[BRIEF DA ABORDAGEM]",
    `Empresa: ${nomeEmpresa ?? "(nome não registrado)"}`,
  ];
  if (dados.cidade) linhas.push(`Cidade: ${dados.cidade}${dados.estado ? `/${dados.estado}` : ""}`);
  // Dados reais do card DESTE lead (concorrente, avaliação, ...): só os que
  // o funil liberou para a IA. Sem eles o agente não tem o que citar — e o
  // roteiro manda não inventar o dado. Vazio = brief como era antes.
  for (const campo of dados.camposDoNegocio) {
    linhas.push(`${campo.label}: ${campo.valor}`);
  }
  if (!dados.fatos.nota)
    linhas.push("Sem nota conferida no brief: não invente elogio com número (registrado como abertura sem dado).");
  linhas.push(
    blocoDoAngulo({
      nomeAgente,
      estado: dados.estadoAngulo,
      fatos: {
        ...dados.fatos,
        empresa: nomeEmpresa,
        siteUrl: dados.fatos.siteUrl ?? input.siteUrl,
      },
      variante,
    }),
  );
  if (input.indicacao) {
    linhas.push(
      `Origem: contato_indicado — ${input.indicacao.indicado_por_nome} da ${input.indicacao.empresa} passou o contato de ${input.indicacao.nome_indicado} e disse que é ele quem decide.`,
    );
    if (input.siteUrl) {
      linhas.push("Origem: site_gerado — o site desta empresa já está pronto e publicado.");
      linhas.push(`Site (CONTEXTO SEU — NÃO ESCREVA O LINK NA MENSAGEM): ${input.siteUrl}`);
    }
    linhas.push(
      "Escreva a primeira mensagem seguindo o Estado 0 do seu roteiro, apresentando-se como quem foi indicado por essa pessoa. JÁ se sabe que o indicado é quem decide: nunca pergunte pelo responsável nem peça contato de outra pessoa.",
    );
  } else if (input.finalidade === "followup") {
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
    if (input.objetivoPasso?.trim()) {
      linhas.push(
        `Objetivo deste passo do fluxo: ${input.objetivoPasso.trim()}`,
        "Cumpra o objetivo escrevendo com suas palavras; a orientação não é texto para copiar.",
      );
    }
    if (dados.camposDoNegocio.length > 0) {
      linhas.push(
        "Use um fato real do card acima como elemento novo (nome, cidade, nota/reviews, serviço/categoria); concorrente só se estiver conferido no card. Sem link sem autorização.",
      );
    }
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

  // Nome do agente configurado pelo tenant (peça 7): a cópia do admin vence;
  // sem cópia/custom, vale o nome do agente publicado. Nunca "Franz" fixo —
  // Franz só quando é o nome configurado daquele tenant (ex.: tenant 2/B2B).
  let copia = null;
  try {
    copia = await carregarCopiaDoTenant(pool, input.organizationId);
  } catch {
    copia = null;
  }
  const nomeAgente =
    (copia?.agent?.base_mode !== "native" ? copia?.agent?.agent_name?.trim() : null) ||
    agent.agentName?.trim() ||
    null;
  const ehSdr = input.siteUrl !== null || dados.estadoAngulo !== null;
  if (ehSdr && !nomeAgente) {
    logger.warn("[fila-b2b] tenant sem nome de agente configurado; abordagem SDR não gerada", {
      organization_id: input.organizationId,
      lead_id: input.leadId,
      request_id: input.requestId,
    });
    return { ok: false, reason: "sem_nome_agente" };
  }

  const variante = varianteDoPrompt(agent.systemPrompt);

  // O bloco "CONFIGURACAO DO TENANT" e o nome template já vêm aplicados pelo
  // `loadPublishedAgentConfigById` — aqui só entra quando o loader não os
  // trouxe, pela MESMA função; o marcador impede duplicar.
  let systemPrompt = agent.systemPrompt;
  if (!systemPrompt.includes(MARCADOR_BLOCO_DO_TENANT)) {
    systemPrompt = aplicarConfigDoTenantAoPrompt(systemPrompt, copia);
  }

  const system =
    `${systemPrompt}\n\n` +
    "[MODO ABORDAGEM DA FILA] Você está escrevendo UMA mensagem de WhatsApp para ESTA empresa, " +
    "para envio imediato. Gere só o texto da mensagem, sem aspas nem comentários. " +
    (ehSdr
      ? "Siga o estado do brief: bolhas curtas separadas por linha em branco, uma ideia por bolha, " +
        "no máximo uma pergunta por bolha. Link só se o estado do brief liberar, e só o link deste lead. "
      : "NUNCA inclua link, URL ou endereço de site — o link só sai depois, quando o cliente autorizar. " +
        "1 a 2 frases curtas, no máximo uma pergunta por vez, no seu tom. ") +
    "Escreva uma mensagem nova, própria para ESTA empresa (use o nome dela quando couber); " +
    "nada de texto genérico que serviria para qualquer empresa. " +
    "Apresente-se só pelo seu nome, sem nome de empresa depois dele.";

  const brief = montarBriefDaAbordagem(input, dados, nomeAgente, variante);
  const chamarModelo = async (messages: ModelMessage[]): Promise<string> => {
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
    return result.text ?? "";
  };

  let texto: string;
  try {
    texto = await chamarModelo([{ role: "user", content: brief }]);
  } catch (err) {
    logger.warn("[fila-b2b] modelo indisponível para escrever a abordagem", {
      organization_id: input.organizationId,
      agent_id: input.agentId,
      lead_id: input.leadId,
      request_id: input.requestId,
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    });
    return { ok: false, reason: "modelo_indisponivel" };
  }

  if (!ehSdr) {
    const valido = validarTextoDaAbordagem(texto, input.siteUrl);
    if (valido === null) return { ok: false, reason: "vazio" };
    return { ok: true, texto: valido };
  }

  // VALIDADOR POR ESTADO (peça 8): falhou, reescreve UMA vez com o motivo e
  // registra; falhou de novo, NÃO envia aquela mensagem e registra. Melhor
  // não mandar do que mandar quebrado (link frio, nome errado, fato inventado).
  const estadoAtual = dados.estadoAngulo;
  const followupsFeitos = estadoAtual?.followups ?? [];
  const ctx: ContextoValidacao = {
    estado: input.finalidade === "followup" ? (estadoAtual?.estado ?? 0) : 0,
    nomeAgente,
    fatos: {
      ...dados.fatos,
      empresa: input.indicacao?.empresa ?? dados.nomeEmpresa,
      siteUrl: dados.fatos.siteUrl ?? input.siteUrl,
    },
    variante,
    linkAutorizado: Boolean(
      estadoAtual?.quer_ver_em || estadoAtual?.preco_insistido_em,
    ),
    followup:
      input.finalidade === "followup"
        ? followupsFeitos.length === 0
          ? "d2"
          : followupsFeitos.length === 1
            ? "d5"
            : "d7"
        : null,
    dorJaMostrada: Boolean(estadoAtual?.dor_mostrada_em) || (estadoAtual?.estado ?? 0) >= 1,
    linkJaEnviado: Boolean(estadoAtual?.link_enviado_em),
    precoPedido: Boolean(estadoAtual?.preco_pedido_em),
    precoInsistido: Boolean(estadoAtual?.preco_insistido_em),
    recusou: Boolean(estadoAtual?.recusou_em),
    encerrado: Boolean(estadoAtual?.encerrado_em),
    aberturaFria: input.finalidade !== "followup",
    valorCliente: estadoAtual?.valor_cliente ?? null,
    recadoRoboDeixado: Boolean(estadoAtual?.recado_robo_em),
    naoRepetirResponsavel: Boolean(
      estadoAtual?.dono_confirmado_em ||
        estadoAtual?.dono_nome ||
        estadoAtual?.indicado_por ||
        estadoAtual?.recado_atendente_em ||
        input.indicacao,
    ),
    donoConfirmado: Boolean(estadoAtual?.dono_confirmado_em || input.indicacao),
    // Objeção suave ainda sem contorno: follow-up pede permissão para
    // mostrar sem custo, sem empurrar link.
    objecaoSuave: Boolean(
      input.finalidade === "followup" &&
        estadoAtual?.objecao_em &&
        !estadoAtual?.objecao_contornada_em,
    ),
  };
  const limpar = (t: string): string => {
    let limpo = t.trim();
    if (limpo.length >= 2 && limpo.startsWith('"') && limpo.endsWith('"'))
      limpo = limpo.slice(1, -1).trim();
    return limpo.slice(0, TETO_DE_CARACTERES).trim();
  };
  const registrarValidacao = async (
    motivos: MotivoValidacao[],
    desfecho: "reescreveu" | "barrou",
  ): Promise<void> => {
    logger.warn("[fila-b2b] validador do ângulo barrou a mensagem", {
      organization_id: input.organizationId,
      lead_id: input.leadId,
      request_id: input.requestId,
      codigos: motivos.map((m) => m.codigo),
      desfecho,
    });
    await gravarEstadoAngulo(pool, input.organizationId, input.leadId, {
      validacao: [
        ...(estadoAtual?.validacao ?? []),
        { em: new Date().toISOString(), codigos: motivos.map((m) => m.codigo), desfecho },
      ],
    });
  };

  let candidato = dividirEmBolhas(limpar(texto));
  let veredito = validarMensagemAngulo(candidato, ctx);
  if (!veredito.ok) {
    await registrarValidacao(veredito.motivos, "reescreveu");
    try {
      candidato = dividirEmBolhas(limpar(
        await chamarModelo([
          { role: "user", content: brief },
          { role: "assistant", content: candidato },
          {
            role: "user",
            content:
              "A mensagem acima foi barrada antes do envio pelos motivos: " +
              veredito.motivos.map((m) => m.mensagem).join(" ") +
              " Reescreva a mensagem inteira corrigindo isso, no mesmo estado do brief. Só o texto da mensagem.",
          },
        ]),
      ));
    } catch {
      return { ok: false, reason: "modelo_indisponivel" };
    }
    veredito = validarMensagemAngulo(candidato, ctx);
    if (!veredito.ok) {
      await registrarValidacao(veredito.motivos, "barrou");
      return { ok: false, reason: "validacao", motivos: veredito.motivos };
    }
  }
  if (candidato === "") return { ok: false, reason: "vazio" };

  // Estado por desfecho gravado pelo tick SÓ após o envio aceito (aqui a
  // mensagem ainda pode falhar no canal e o estado mentiria).
  const agoraIso = new Date().toISOString();
  const anguloPatch: Partial<EstadoDesfechoAngulo> =
    input.finalidade === "followup"
      ? {
          estado: estadoAtual?.estado ?? 0,
          followups: [...followupsFeitos, ctx.followup ?? "d2"],
          fato_usado: ctx.followup ?? "d2",
          variante_sdr: variante,
          ...(() => {
            const citados = tiposFatoCitados(
              candidato,
              input.indicacao?.empresa ?? dados.nomeEmpresa,
              dados.fatos,
            );
            return citados.length > 0 && !estadoAtual?.fato_citado_em
              ? { fato_citado_em: agoraIso, fatos_citados: citados }
              : {};
          })(),
          ...(candidato.includes(ctx.fatos.siteUrl ?? "\0") ? { link_enviado_em: agoraIso } : {}),
          ...(ctx.objecaoSuave ? { objecao_contornada_em: agoraIso } : {}),
        }
      : {
          estado: 0,
          abertura_em: agoraIso,
          variante_sdr: variante,
          ...(() => {
            const citados = tiposFatoCitados(
              candidato,
              input.indicacao?.empresa ?? dados.nomeEmpresa,
              dados.fatos,
            );
            return citados.length > 0
              ? { fato_citado_em: agoraIso, fatos_citados: citados }
              : {};
          })(),
          ...(input.indicacao
            ? {
                indicado_por: input.indicacao.indicado_por_nome,
                ...(input.indicacao.nome_indicado
                  ? {
                      nome_indicado: input.indicacao.nome_indicado,
                      dono_nome: input.indicacao.nome_indicado,
                    }
                  : {}),
                empresa_indicacao: input.indicacao.empresa,
              }
            : {}),
        };
  return { ok: true, texto: candidato, anguloPatch };
}
