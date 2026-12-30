/**
 * ROTEIRO DO SDR (dono, 15/dez + 22/dez/2026): fato real primeiro, genérico
 * nunca — abertura e primeiras mensagens citam nome, cidade, nota/reviews,
 * serviço/categoria e fato do card ANTES de falar de site ou concorrente.
 * Concorrente só com prova conferida no card; sem prova, nem genérico.
 * Uma etapa por resposta: responsável → fato + confirma site → (A) dor sem
 * inventar concorrente / (B) decisão sem risco → pede permissão → link só
 * autorizado ou pedido → feedback → preço/fechamento. Estado é GUIA, não
 * porta: quem pula etapa é atendido na etapa dele, mas link sem permissão,
 * após recusa ou para robô/atendente é barrado pelo validador.
 *
 * Genérico para todos os tenants: nenhum tenant (nem o 2) tem ajuste manual
 * aqui — o nome certo é o configurado pelo tenant e "Franz" só passa quando
 * é o nome configurado daquele tenant.
 *
 * ESTADO POR DESFECHO: vive em `crm_leads.custom_fields.angulo_sdr` (jsonb,
 * merge no nível da chave — `jsonb_set` não cria intermediária ausente).
 * Sem migration: a chave é interna, nunca declarada no funil, e só este
 * módulo a lê/escreve. Campo sem conferência NÃO entra no brief: é assim que
 * se impede invenção — o modelo não cita o que não recebeu.
 */
import type pg from "pg";

import { logger } from "@/lib/logger";
import {
  ehConfirmacaoAutomaticaDeRecado,
  ehEncerramentoDoLead,
  ehRecusaSecaDoLead,
} from "./encerramento";
import { DADOS_REAIS_DO_LEAD } from "@/lib/agent-engine/agent/negocio-do-followup";

export type EstadoAngulo = 0 | 1 | 2 | 3 | 4;

export interface EstadoDesfechoAngulo {
  estado: EstadoAngulo;
  dono_nome?: string;
  dono_confirmado_em?: string;
  recado_robo_em?: string;
  recado_atendente_em?: string;
  /**
   * Secretária/atendente se ofereceu para tratar ("pode ser comigo",
   * vigia 10:27): caminho válido sem o responsável confirmar — recado
   * curto permitido, pitch de site continua barrado, e nunca repetir o
   * pedido de chamar o responsável nem o contato dele.
   */
  atendente_que_trata_em?: string;
  ja_tem_site_em?: string;
  /**
   * Nome da empresa estranhado/corrigido pelo lead (vigia 13:27): a
   * secretária estranhou o nome do card e o agente insistiu nele. Nome
   * corrigido é aceito na hora, com desculpa, e passa a ser o nome usado.
   */
  nome_estranhado_em?: string;
  nome_correto_empresa?: string;
  /**
   * Site em criação/quase pronto (vigia 13:27, Kevin): não é site no ar,
   * não encerra nem sai do follow-up — pergunta quando entra no ar e
   * oferece a base sem custo para comparar, próximo passo com dia.
   */
  site_em_criacao_em?: string;
  /**
   * Objeção suave (dono, 16/dez 14:45): "não precisa", "já tem site",
   * site quase pronto ou "não quero" ditos UMA vez não encerram — o SDR
   * contorna na hora (reconhecer, dor, comparar sem custo, link real,
   * próximo passo). `objecao_contornada_em` grava depois do envio aceito
   * do contorno; resposta vaga/estranhamento depois da pesquisa com o
   * dono dentro (Luiz, elétrica, 16/dez) entra no mesmo contorno. Objeção
   * suave de novo depois disso é repetição: uma
   * despedida respeitosa e silêncio, sem loop. Recusa seca ("não me
   * mande mais") continua parada única desde a primeira vez.
   */
  objecao_em?: string;
  objecao_tipo?: "nao_precisa" | "ja_tem_site" | "site_em_criacao" | "nao_quero" | "resposta_vaga";
  objecao_contornada_em?: string;
  objecao_repetida_em?: string;
  preco_pedido_em?: string;
  preco_insistido_em?: string;
  ocupado_hora?: string;
  recusou_em?: string;
  /** Encerramento claro ("Agradecemos o contato"): parada única, vigia 11:27. */
  encerrado_em?: string;
  despedida_enviada_em?: string;
  dor_mostrada_em?: string;
  link_enviado_em?: string;
  abertura_em?: string;
  indicado_por?: string;
  /** Nome do indicado (quem decide), gravado na indicação/abertura. */
  nome_indicado?: string;
  empresa_indicacao?: string;
  nome_perguntado_em?: string;
  /** Dúvida do lead ("o que seria?", vigia 14:27): responder antes de repetir pergunta. */
  duvida_em?: string;
  duvida_respondida_em?: string;
  pesquisa_mostrada_em?: string;
  confirmou_sem_site_em?: string;
  dor_confirmada_em?: string;
  solucao_apresentada_em?: string;
  quer_ver_em?: string;
  gostou_em?: string;
  objecao_preco_em?: string;
  /** Valor que o cliente disse considerar justo (fecha só se >= 497). */
  valor_cliente?: number;
  valor_abaixo_piso_em?: string;
  fechamento_em?: string;
  mudancas_pedidas_em?: string;
  quer_pensar_em?: string;
  golpe_suspeita_em?: string;
  followups?: string[];
  fato_usado?: string;
  /** Braço do experimento A/B gravado na abertura (follow-up/resposta herdam). */
  variante_sdr?: "A" | "B";
  /** Primeira citação de fato real do card (métrica fato_citado). */
  fato_citado_em?: string;
  fatos_citados?: string[];
  /** Motivos do validador já registrados (medição, nunca texto do lead). */
  validacao?: { em: string; codigos: string[]; desfecho: "reescreveu" | "barrou" }[];
}

export interface FatosDoBrief {
  empresa?: string | null;
  nota: string | null;
  avaliacoes: string | null;
  /** Só quando conferido de verdade; senão null e o campo some do brief. */
  concorrenteConferido: string | null;
  /** Nome gravado sem conferência: fora do brief, dentro do validador. */
  concorrenteNaoConferido: string | null;
  siteUrl: string | null;
  temSite: boolean | null;
  segmento: string | null;
  cidade: string | null;
  comentariosResumo?: string | null;
}

function texto(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

/** Concorrente conferido: flag explícita da origem (`concorrente_conferido`). */
export function concorrenteConferido(custom: Record<string, unknown>): string | null {
  if (custom.concorrente_conferido !== true) return null;
  return texto(custom.concorrente);
}

const UFS = new Set([
  "ac","al","ap","am","ba","ce","df","es","go","ma","mt","ms","mg","pa","pb",
  "pr","pe","pi","rj","rn","rs","ro","rr","sc","sp","se","to",
]);

/**
 * Cidade citável do card: "Estreito, Florianópolis" → Florianópolis;
 * "Guara, brasilia" → Brasilia; "MT"/"SP" (UF solta) → null. Citar UF como
 * cidade é fato errado disfarçado de personalização.
 */
export function cidadeLimpa(bruta: string | null | undefined): string | null {
  const t = texto(bruta);
  if (!t) return null;
  const partes = t.split(",").map((x) => x.trim()).filter(Boolean);
  const candidata = partes.length > 1 ? partes[partes.length - 1] : t;
  if (!candidata || candidata.length <= 2) return null;
  if (UFS.has(candidata.toLowerCase())) return null;
  if (/^\d+$/.test(candidata)) return null;
  return candidata.charAt(0).toUpperCase() + candidata.slice(1);
}

export function fatosDoBrief(
  custom: Record<string, unknown> | null | undefined,
  siteUrlFallback?: string | null,
): FatosDoBrief {
  const c = custom ?? {};
  const conferido = concorrenteConferido(c);
  const temSiteBruto = c.tem_site;
  return {
    nota: texto(c.avaliacao),
    avaliacoes: texto(c.qtd_avaliacoes),
    concorrenteConferido: conferido,
    concorrenteNaoConferido: conferido ? null : texto(c.concorrente),
    // FONTE ÚNICA (gate global, 30/dez): o site do ITEM da fila
    // (`prospecting_queue_items.site_url`, o publicado) vence a cópia do
    // card (`custom_fields.site_url`), que pode estar velha ou de outro
    // tenant. Sem item (turno de resposta), o card continua sendo o fato.
    siteUrl: texto(siteUrlFallback) ?? texto(c.site_url) ?? null,
    segmento: texto(c.segmento),
    cidade: cidadeLimpa(texto(c.cidade)),
    comentariosResumo: texto(c.comentarios_resumo),
    // `tem_site` chutado (texto livre) não é fato: só booleano ou sim/não exato.
    temSite:
      typeof temSiteBruto === "boolean"
        ? temSiteBruto
        : temSiteBruto === "sim"
          ? true
          : temSiteBruto === "nao" || temSiteBruto === "não"
            ? false
            : null,
  };
}

/**
 * As linhas de dado real do brief — a MESMA lista do turno de resposta
 * (`DADOS_REAIS_DO_LEAD`), sem depender de `ia_pode_ler` do funil. Era esse o
 * 0/13 de Gabriel (81) e Rudinei (82): a abertura só lia campo liberado no
 * funil e o campo não estava liberado. Exceções por conferência:
 * concorrente sem conferência sai; `tem_site` não-booleano sai.
 */
export function linhasDeDadosReais(
  custom: Record<string, unknown> | null | undefined,
  jaDeclaradas: ReadonlySet<string> = new Set(),
): { chave: string; label: string; valor: string }[] {
  const c = custom ?? {};
  const fatos = fatosDoBrief(c);
  const linhas: { chave: string; label: string; valor: string }[] = [];
  for (const [chave, rotulo] of DADOS_REAIS_DO_LEAD) {
    if (jaDeclaradas.has(chave) && chave !== "concorrente" && chave !== "tem_site") continue;
    if (chave === "concorrente") {
      if (fatos.concorrenteConferido)
        linhas.push({ chave, label: "Concorrente (conferido, tem site)", valor: fatos.concorrenteConferido });
      continue;
    }
    if (chave === "tem_site") {
      if (fatos.temSite !== null)
        linhas.push({ chave, label: rotulo, valor: fatos.temSite ? "Sim" : "Não" });
      continue;
    }
    const bruto = c[chave];
    const valor =
      typeof bruto === "boolean" ? (bruto ? "Sim" : "Não") : texto(bruto);
    if (valor !== null) linhas.push({ chave, label: rotulo, valor });
  }
  return linhas;
}

export function lerEstadoAngulo(
  custom: Record<string, unknown> | null | undefined,
): EstadoDesfechoAngulo | null {
  const bruto = (custom ?? {}).angulo_sdr;
  if (bruto === null || typeof bruto !== "object" || Array.isArray(bruto)) return null;
  const e = bruto as Record<string, unknown>;
  const estado = [0, 1, 2, 3, 4].includes(e.estado as number)
    ? (e.estado as EstadoAngulo)
    : 0;
  return { ...(e as unknown as EstadoDesfechoAngulo), estado };
}

/** Contexto SDR = lead com site gerado ou estado do ângulo já gravado. */
export function ehContextoSdr(custom: Record<string, unknown> | null | undefined): boolean {
  const c = custom ?? {};
  return texto(c.site_url) !== null || lerEstadoAngulo(c) !== null;
}

/**
 * Frase de fato real do card, na ordem do dono (22/dez): nome, serviço/
 * categoria, cidade, nota/reviews. Só entra o que o card tem — fato
 * ausente é omitido, nunca inventado. Devolve também os tipos citados
 * para a métrica `fato_citado`.
 */
export function fraseFatosReais(
  empresa: string | null | undefined,
  fatos: FatosDoBrief | null | undefined,
): { texto: string | null; tipos: string[] } {
  const f = fatos ?? ({} as FatosDoBrief);
  const nome = empresa?.trim() || f.empresa?.trim() || null;
  const tipos: string[] = [];
  const partes: string[] = [];
  if (nome) {
    partes.push(`a ${nome}`);
    tipos.push("nome");
  }
  if (f.segmento) {
    partes.push(f.segmento.charAt(0).toLowerCase() + f.segmento.slice(1));
    tipos.push("segmento");
  }
  const cidade = cidadeLimpa(f.cidade);
  if (cidade) {
    partes.push(`em ${cidade}`);
    tipos.push("cidade");
  }
  const notaReviews = [
    f.nota ? `nota ${f.nota}` : null,
    f.avaliacoes ? `${f.avaliacoes} avaliações` : null,
  ].filter(Boolean).join(" com ");
  if (notaReviews) {
    partes.push(`${notaReviews} no Google`);
    if (f.nota) tipos.push("nota");
    if (f.avaliacoes) tipos.push("reviews");
  }
  if (partes.length === 0) return { texto: null, tipos };
  return { texto: partes.join(", "), tipos };
}

/** Tipos de fato do card efetivamente citados num texto (métrica). */
export function tiposFatoCitados(
  textoMsg: string,
  empresa: string | null | undefined,
  fatos: FatosDoBrief | null | undefined,
): string[] {
  const f = fatos ?? ({} as FatosDoBrief);
  const norm = (x: string) =>
    x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const t = norm(textoMsg);
  const tipos: string[] = [];
  const nome = empresa?.trim() || f.empresa?.trim();
  if (nome && t.includes(norm(nome))) tipos.push("nome");
  const cidade = cidadeLimpa(f.cidade);
  if (cidade && t.includes(norm(cidade))) tipos.push("cidade");
  if (f.segmento && t.includes(norm(f.segmento))) tipos.push("segmento");
  if (f.nota && t.includes(norm(f.nota))) tipos.push("nota");
  if (f.avaliacoes && t.includes(norm(f.avaliacoes))) tipos.push("reviews");
  return tipos;
}

/**
 * Abertura fria do roteiro: fato real primeiro, uma bolha, sem pitch de
 * site/link/preço. "Olá, tudo bem? Vi a {empresa}, {segmento} em {cidade},
 * nota X com Y avaliações no Google. Falo com o responsável?"
 */
export function aberturaSdr(
  empresa: string | null,
  indicadoPor?: string | null,
  nomeIndicado?: string | null,
  fatos?: FatosDoBrief | null,
): string {
  const fato = fraseFatosReais(empresa, fatos);
  // Indicado: já se sabe que é ele quem decide — abertura NUNCA re-pergunta
  // o responsável (vigia 09:27).
  if (indicadoPor?.trim()) {
    const nome = nomeIndicado?.trim() ? `, ${nomeIndicado.trim().split(/\s+/)[0]}` : "";
    const sobre = fato.texto ? ` sobre ${fato.texto}` : empresa?.trim() ? ` sobre a ${empresa.trim()}` : "";
    return `Olá${nome}, tudo bem? ${indicadoPor.trim()} me passou seu contato e disse que é você quem decide${sobre}. Posso te contar rapidinho o motivo?`;
  }
  if (fato.texto && fato.tipos.length >= 2)
    return `Olá, tudo bem? Vi ${fato.texto}. Falo com o responsável?`;
  const alvo = empresa?.trim() ? `o responsável pela ${empresa.trim()}` : "o responsável";
  return `Olá, tudo bem? Falo com ${alvo}?`;
}

/** Bloco do ângulo para o brief (abertura e turno): nome, estado e a regra do link. */
export function blocoDoAngulo(input: {
  nomeAgente: string | null;
  estado: EstadoDesfechoAngulo | null;
  fatos: FatosDoBrief;
  variante?: "A" | "B";
}): string {
  const e = input.estado;
  const link = input.fatos.siteUrl;
  const variante = input.variante ?? e?.variante_sdr ?? "A";
  const linhas = ["[ROTEIRO DO DONO — ETAPA DA CONVERSA (guia, não porta)]"];
  if (input.nomeAgente)
    linhas.push(
      `Nome do agente (configurado pelo tenant): ${input.nomeAgente}. Apresente-se só com esse nome, sem "da FraLib" depois, nunca outro nome.`,
    );
  // FATO REAL PRIMEIRO (dono, 22/dez): vale A e B, acima de memória/KB.
  const fatoFrase = fraseFatosReais(input.fatos.empresa, input.fatos);
  linhas.push(
    `FATO REAL PRIMEIRO: nas primeiras mensagens cite os dados reais do card ANTES de falar de site ou concorrente — nome, serviço/categoria, cidade, nota/reviews e fato do card${fatoFrase.texto ? `: ${fatoFrase.texto}` : " (card sem fato citável: não invente, use só o nome da empresa)"}. Genérico ("empresas como a sua", "bem avaliado" sem número, dor pronta) é proibido. Fato ausente se omite. Uma etapa por resposta, máximo 2 bolhas curtas, pare e espere. Link só depois de autorização explícita ou pedido para ver; QUALQUER pessoa que pedir ou autorizar receber — responsável, atendente, secretária ou quem encaminhar — recebe o link real nesta resposta e o feedback é pedido depois, sem exigir responsável. Recusa/opt-out e robô/menu nunca recebem link.`,
  );
  if (variante === "B")
    linhas.push(
      "VARIANTE B — DECISÃO SEM RISCO: depois do fato real e de ele confirmar que não tem site (ou responder sem recusar), substitua dor genérica por: sei que oferta de site virou mensagem repetida; por isso não vim vender promessa, montei uma versão com os dados de vocês para você julgar pronta. Ver não custa; só tem custo se decidir publicar. Posso te mostrar? Pare e espere, sem link junto e sem preço nesta etapa.",
    );
  linhas.push(
    "Estado é guia: qualquer humano que não recusa avança. Se ele pular etapa (pedir para ver, preço, dizer que gostou), atenda na etapa dele sem voltar atrás nem repetir pergunta já respondida. Bolha curta separada por linha em branco, uma pergunta por vez.",
  );
  if (e?.dono_nome) linhas.push(`Responsável: ${e.dono_nome} (nome que ele disse). Use o nome dele.`);
  if (e?.indicado_por)
    linhas.push(
      `Contato indicado por ${e.indicado_por}${e.nome_indicado ? `, e quem decide é ${e.nome_indicado}` : ", e é ele quem decide"}: JÁ se sabe quem decide — nunca pergunte pelo responsável nem peça contato de outra pessoa. Cite quem indicou e avance (apresentação, pesquisa, dor, link conforme a etapa).`,
    );
  if (e?.followups?.length) linhas.push(`Follow-ups já enviados: ${e.followups.join(", ")}. Fato já usado não repete; follow-up traz fato novo, sem repetir a abertura.`);
  if (input.fatos.concorrenteConferido)
    linhas.push(
      `Concorrente conferido no card: ${input.fatos.concorrenteConferido}. Só este pode ser citado, com o fato conferido; nenhum outro.`,
    );
  else
    linhas.push(
      "Sem concorrente conferido no card: NÃO fale de concorrente, nem genérico (\"concorrente aqui de perto tem site\", \"cliente cai em quem aparece\"). Dor sem concorrente: quem procura no Google e não acha vocês não tem como chamar vocês.",
    );

  const fatoReal = [
    input.fatos.nota ? `nota ${input.fatos.nota}` : null,
    input.fatos.avaliacoes ? `${input.fatos.avaliacoes} avaliações` : null,
  ].filter(Boolean).join(", ");
  const pesquisaBase = `cite primeiro o fato real do card${fatoFrase.texto ? ` (${fatoFrase.texto})` : ""}${fatoReal ? `, CITE o número exato do card: ${fatoReal}` : " (sem nota/reviews no card: NÃO diga \"bem avaliado\" nem invente número)"}, e só depois fale de site`;
  // Card diz que JÁ TEM site (Luiz, elétrica, 16/dez): afirmar "não achei
  // site" contra o próprio card nasceu a conversa errada. Reconhece o
  // site atual e compara — nunca nega o card.
  const pesquisa = input.fatos.temSite === true
    ? `${pesquisaBase}, e o card confirma que vocês já têm site — reconheça o site atual, NUNCA diga que não achou site nem pergunte se têm site`
    : `${pesquisaBase}, mas não achei site`;

  if (e?.recusou_em) {
    linhas.push("Ele RECUSOU: parada única. Uma despedida curta e respeitosa, sem pitch, sem link, sem preço — e nenhuma mensagem nova depois. Fora do follow-up.");
  } else if (e?.encerrado_em) {
    linhas.push("Ele ENCERROU (\"Agradecemos o contato\" e afins): no máximo uma despedida curta NA HORA, sem pitch, sem link, sem preço e sem \"fico no aguardo\". Nenhuma mensagem nova depois, nunca acordar após silêncio para insistir. Fora do follow-up.");
  } else if (e?.quer_ver_em && link && !e?.link_enviado_em) {
    // Dono 29/dez (Amízia): quem pede recebe. Este ramo vence atendente,
    // recado, dúvida e objeção — pedir o link não volta para pedir dono.
    linhas.push(
      `A pessoa pediu ou autorizou receber o link: mande o link real NESTA resposta, em bolha própria — ${link} — mesmo que ela seja atendente/secretária ou vá encaminhar ao setor responsável. Não peça responsável nem contato antes. Depois do link, peça feedback sincero (o que achou, o que mudaria). Sem preço junto do link.`,
    );
  } else if (e?.nome_estranhado_em && !e?.dono_confirmado_em) {
    // Vigia 13:27: secretária estranhou o nome do card e o agente insistiu
    // nele ("Não, é com a Centro Automotivo Gravataí mesmo").
    linhas.push(
      `Ela estranhou/corrigiu o nome da empresa${e.nome_correto_empresa ? ` — o nome certo é ${e.nome_correto_empresa}` : ""}: peça desculpa curto, aceite o nome que ela disse na hora e confirme se é a mesma empresa do perfil no Google. NUNCA insista no nome do card nem corrija ela; daqui para frente use o nome dela. Confirmando que é a mesma, siga pedindo o responsável ou o recado, sem pitch.`,
    );
  } else if (e?.objecao_em && !e?.objecao_contornada_em) {
    // Dono, 16/dez 14:45: primeira objeção suave ("não precisa", "já tem
    // site", site quase pronto, "não quero") NÃO é fim — contornar na
    // hora. Agradecer e encerrar aqui é aceitar a objeção como fim.
    const reconhece =
      e.objecao_tipo === "ja_tem_site"
        ? "Ele já tem site: não discuta nem repita que não achou. Reconheça o site dele"
        : e.objecao_tipo === "site_em_criacao"
          ? "O site dele está EM CRIAÇÃO, ainda não está no ar: reconheça, pergunte quando entra no ar (sem falar mal de quem está fazendo)"
          : e.objecao_tipo === "nao_precisa"
            ? "Ele disse que não precisa: reconheça sem discutir"
              : e.objecao_tipo === "resposta_vaga"
                ? `Ele respondeu vago ou estranhou a busca depois da pesquisa (\"não achou?\", \"busca foi por onde?\", \"está tudo certo\"): responda curto o que ele perguntou — a busca foi no Google por ${input.fatos.segmento ?? "empresas do nicho dele"}${input.fatos.cidade ? ` em ${input.fatos.cidade}` : ""} e o perfil bem avaliado você achou${input.fatos.temSite === true ? "; o card confirma que ele já tem site, então reconheça o site atual e NUNCA repita que não achou site" : ""} — sem discutir, sem pedir o link dele e sem oferecer saída`
                : "Ele disse que não quer: reconheça sem discutir";
    linhas.push(
      `${reconhece}. Não empurre link depois de objeção: valide, cite um fato real do card se ainda não citou, e peça permissão uma vez — ${variante === "B" ? "\"posso te mostrar a versão pronta só como referência para o futuro, sem custo para ver? Se preferir, encerro por aqui.\"" : "\"posso te mostrar uma base pronta para comparar, sem custo para ver? Se preferir, encerro por aqui.\""} Pare e espere e feche o próximo passo com dia se ele aceitar ver. Se recusar de novo, agradeça e encerre sem link. Nunca peça o link do site dele.`,
    );
  } else if (e?.site_em_criacao_em && !e?.link_enviado_em) {
    // Legado (antes de objecao_em): vigia 13:27 (Kevin) — site em criação
    // não encerra nem sai do follow-up, sem saída fácil.
    linhas.push(
      "O site dele está EM CRIAÇÃO, ainda não está no ar: reconheça, pergunte quando entra no ar e peça permissão para mostrar a base pronta só como comparação, sem custo para ver — sem link junto, sem falar mal de quem está fazendo. Feche o próximo passo com dia se ele aceitar ver. Pare e espere.",
    );
  } else if (e?.ja_tem_site_em && !e?.objecao_contornada_em) {
    // Legado (antes de objecao_em): já tem site também contorna comparando.
    linhas.push(
      "Ele já tem site no ar: não discuta nem repita que não achou. Reconheça o site atual, cite o fato real do card e peça permissão para mostrar a base pronta só para comparar, sem custo para ver — sem link junto. Pare e espere.",
    );
  } else if (e?.duvida_em && !e?.duvida_respondida_em && !e?.pesquisa_mostrada_em) {
    // Vigia 14:27 (Edison): "O que seria Franz?" ouviu "Como é seu nome?"
    // repetido, sem resposta. Dúvida se responde curto PRIMEIRO.
    linhas.push(
      `Ele fez uma pergunta em vez de dar o nome (ex.: "o que seria?"): responda a dúvida CURTO primeiro — sou ${input.nomeAgente ?? "o agente configurado"}, vi o perfil da empresa no Google e queria falar com o responsável sobre isso — e só então, na mesma resposta, pergunte o nome dele uma vez. NUNCA repita só "como é seu nome?" sem responder, e sem pitch de site/link/preço antes de ele confirmar — mas se ele pedir ou autorizar receber o link, o link real sai na hora, sem exigir responsável.`,
    );
  } else if (e?.atendente_que_trata_em && !e?.dono_confirmado_em && !e?.indicado_por) {
    // Vigia 10:27 + 13:27: ela se ofereceu para tratar e o agente repetiu o
    // pedido/recado já deixado (inclusive o recado deixado ao robô antes de
    // ela entrar) — recusa na hora. Este ramo vem ANTES do recado ao robô:
    // humano que entrou depois do recado não ouve o recado de novo.
    linhas.push(
      e.recado_atendente_em || e.recado_robo_em
        ? "A atendente se ofereceu para tratar e o recado JÁ foi deixado (com ela ou com o robô/menu antes de ela entrar): responda curto ao que ela perguntou — assunto é o perfil da empresa no Google — se ela pedir/autorizar o link, mande o link real e peça feedback depois; sem pedido, agradeça e pergunte UMA vez o melhor canal ou horário para o responsável, ou encerre curto. NUNCA deixe o mesmo recado de novo, nunca cite nota/avaliações para ela, nunca peça de novo para chamar o responsável nem o contato dele."
        : "A atendente se ofereceu para tratar: aceite o caminho dela, agradeça e deixe UM recado curto sobre o perfil da empresa no Google para ela repassar. Sem pitch completo nem preço sem ela pedir; se ela pedir ou autorizar receber/encaminhar o link, mande o link real e peça feedback depois, sem exigir o responsável. NUNCA peça de novo para chamar o responsável nem o contato dele — ela já disse que trata com ela.",
    );
  } else if (e?.recado_robo_em && !e?.dono_confirmado_em) {
    linhas.push(
      "Recado ao robô/menu já deixado: silêncio até um humano responder. Não converse com menu. Confirmação automática de recado registrado também é robô: não responda, não agradeça de novo, silêncio. Humano que entrar depois não ouve o recado de novo — e se ele perguntar sobre o assunto (\"a respeito do que seria?\"), responda curto na hora (só perfil no Google, sem pitch) e confirme o responsável: pergunta humana nunca fica em silêncio.",
    );
  } else if (e?.fechamento_em) {
    linhas.push(
      "FECHOU (valor aceito): peça as observações para deixar do jeito dele — mudanças, logo, cores, fotos, seções, textos e telefone (pode mandar em áudio e anexos) — e os dados para o contrato. Apresente o site alterado e SÓ depois de ele aprovar o alterado é que vem o pagamento. Nunca peça pagamento antes disso.",
    );
  } else if (e?.mudancas_pedidas_em && !e?.fechamento_em) {
    linhas.push("Ele quer mudar (até tudo): colete as mudanças uma a uma (logo, cores, fotos, seções, textos, telefone; áudio e anexos valem), confirme o que entendeu e diga o próximo passo com dia. Sem discutir gosto, sem preço novo.");
  } else if (e?.valor_cliente !== undefined && e.valor_cliente >= 497) {
    linhas.push(
      `Ele disse R$ ${e.valor_cliente} como justo (acima do piso): aceite esse valor sem voltar para a tabela e pergunte a forma: parcelado ou à vista? Escolhendo, feche pedindo observações/dados do contrato/mudanças/logo/seções/textos/telefone (áudio e anexos valem), apresente o alterado e só aí pagamento.`,
    );
  } else if (e?.valor_abaixo_piso_em) {
    linhas.push(
      "O valor que ele disse ficou abaixo do piso de R$ 497: NÃO feche abaixo do piso e não invente desconto. Reforce o ganho (autoridade e cliente que procura no Google) e o risco zero (só paga depois de aprovado, no ar, domínio e hospedagem de 1 ano). Se não chegar ao piso, próximo passo com dia e encerre com respeito.",
    );
  } else if (e?.golpe_suspeita_em) {
    linhas.push(
      "Ele suspeitou de golpe: responda com prova, sem discutir — não paga nada adiantado, ver não custa e só paga depois de aprovar do jeito dele. Peça permissão para mostrar; link só se ele autorizar ou pedir.",
    );
  } else if (e?.quer_pensar_em) {
    linhas.push("Ele quer pensar: não pressione. Feche um próximo passo com dia certo (ex.: \"posso te chamar quinta para saber o que achou?\") e confirme o dia. Sem desconto para destravar.");
  } else if (e?.objecao_preco_em && e?.link_enviado_em) {
    linhas.push(
      "Objeção de preço depois de ver: pergunte quanto ele considera justo, ligando ao ganho e ao momento. Não baixe sozinho nem ofereça a escada. Valor dele a partir de R$ 497 fecha; abaixo disso é o piso. Sem cartão: Pix recorrente. Entrada + mensalidade só como última cartada no follow-up, com objeção de preço e falta de cartão/dinheiro.",
    );
  } else if ((e?.preco_pedido_em || e?.preco_insistido_em) && link && !e?.link_enviado_em) {
    // Perguntou preço = responde direto na primeira (dono, 28/dez):
    // sem desviar para dor/permissão. Sem perguntar, preço só depois
    // de ver e mostrar interesse (etapa do gostou, abaixo).
    linhas.push(
      `Ele perguntou o preço antes de ver: responda direto, link ANTES do preço, em bolhas separadas — primeiro o link real ${link} para ele ver sem custo, depois âncora curta (mercado R$ 2.000 a R$ 2.500) e o oficial R$ 1.497 em até 12x sem juros ou 5% no Pix, só paga depois de aprovado do jeito dele, com domínio e hospedagem de 1 ano.`,
    );
  } else if ((e?.gostou_em || e?.preco_pedido_em) && e?.link_enviado_em) {
    linhas.push(
      "Ele viu e gostou ou pediu preço: âncora curta (mercado R$ 2.000 a R$ 2.500) e o oficial R$ 1.497 em até 12x sem juros ou 5% no Pix. Só paga depois de deixar do jeito dele e aprovar, com domínio e hospedagem de 1 ano e o site no ar. Sem cartão: Pix recorrente. Pergunte a forma que prefere.",
    );
  } else if (e?.solucao_apresentada_em && !e?.link_enviado_em) {
    linhas.push("A solução já foi apresentada: responda ao que ele disse e convide para ver o site (\"quer que eu te mande para você ver?\"). Pedindo para ver, o link real sai na mesma resposta. Sem preço antes de ele ver.");
  } else if (e?.dor_confirmada_em && !e?.solucao_apresentada_em) {
    linhas.push(
      variante === "B"
        ? "Ele respondeu sem recusar: etapa B — reconheça a saturação, diga que montou uma versão com os dados deles para julgar pronta, ver não custa e só tem custo se decidir publicar. Posso te mostrar? Pare e espere, sem link e sem preço."
        : "Ele reconheceu a dor: solução sem link ainda, em bolhas curtas — já criou um site com os dados públicos de vocês, base pronta sem custo para ver e comparar, com palavras-chave locais; ela melhora com logo, cores e fotos de vocês. NUNCA garanta posição, nota ou cliente. Posso te mandar o link? Pare e espere. Sem preço nesta etapa.",
    );
  } else if (e?.confirmou_sem_site_em && !e?.dor_confirmada_em) {
    linhas.push(
      variante === "B"
        ? "Ele confirmou que não tem site: etapa B direto, sem dor genérica — oferta de site virou mensagem repetida, por isso montei uma versão com os dados de vocês para julgar pronta; ver não custa, só tem custo se decidir publicar. Posso te mostrar? Pare e espere, sem link e sem preço."
        : `Ele confirmou que não tem site: dor antes da solução, dor curta sem inventar concorrente, com o fato do card${input.fatos.segmento || input.fatos.cidade ? ` — quem procura ${input.fatos.segmento ?? "esse serviço"}${input.fatos.cidade ? ` em ${input.fatos.cidade}` : ""} no Google e não acha site de vocês não tem como chamar vocês` : ""}. Pergunte: hoje cliente novo chega mais por indicação ou pelo Google? Pare e espere. Sem solução, link ou preço nesta etapa.`,
    );
  } else if (e?.pesquisa_mostrada_em && !e?.confirmou_sem_site_em) {
    linhas.push("A pesquisa já foi contada: responda ao que ele disse sem repetir. Confirmando que não tem site, a próxima etapa é a dor sem concorrente inventado (A) ou a decisão sem risco (B). Quem pede para ver ou preço é atendido na hora.");
  } else if (e?.dono_nome && !e?.pesquisa_mostrada_em) {
    linhas.push(
      input.fatos.temSite === true
        ? `Ele disse o nome: responda usando o nome dele, ${pesquisa}. Reconheça o site atual sem falar mal dele e pergunte se ele traz cliente novo pelo Google. Pare e espere. Sem link e sem preço nesta etapa.`
        : `Ele disse o nome: responda usando o nome dele e conte a pesquisa em bolhas curtas — ${pesquisa}. Pergunte se é isso mesmo, se realmente não têm site. Sem link, sem preço e sem dizer que criou site ainda.`,
    );
  } else if (e?.recado_atendente_em && !e?.dono_confirmado_em && !e?.indicado_por) {
    linhas.push(
      "Recado com a atendente JÁ foi pedido: agradeça curto e encerre (\"Obrigado! Fico no aguardo por aqui.\"). NUNCA peça de novo o responsável nem o contato dele, em nenhum turno. Só volte a avançar se o responsável entrar ou ela passar o contato por conta própria.",
    );
  } else if (e?.indicado_por && !e?.pesquisa_mostrada_em && !e?.dono_nome) {
    linhas.push(
      input.fatos.temSite === true
        ? `Ele foi indicado como quem decide: NÃO pergunte pelo responsável. Apresente-se (sou ${input.nomeAgente ?? "o agente configurado"}), cite quem indicou, ${pesquisa}. Reconheça o site atual e pergunte se ele traz cliente novo pelo Google. Pare e espere. Sem link e sem preço ainda.`
        : `Ele foi indicado como quem decide: NÃO pergunte pelo responsável. Apresente-se (sou ${input.nomeAgente ?? "o agente configurado"}), cite quem indicou e conte a pesquisa em bolhas curtas — ${pesquisa}. Pergunte se é isso mesmo, se realmente não têm site. Sem link e sem preço ainda.`,
    );
  } else if (e?.dono_confirmado_em && !e?.dono_nome) {
    linhas.push(
      `O responsável JÁ entrou ("sou eu"): NÃO peça o responsável de novo. Apresente-se — "prazer, sou ${input.nomeAgente ?? "o agente configurado"}" — cite o fato real do card${fatoFrase.texto ? ` (${fatoFrase.texto})` : ""} ANTES de falar de site, e pergunte como é o nome dele. Máximo 2 bolhas curtas, sem link e sem preço. Pare e espere.`,
    );
  } else {
    linhas.push(
      "Abertura já enviada pedindo o responsável. Se um humano responder sem se confirmar dono, responda curto e confirme se fala com o responsável, sem pitch e sem link. Robô/menu: um recado curto pedindo o responsável ou o contato dele, sem pitch e sem link, e silêncio depois. Atendente que não é o responsável: peça o responsável ou o contato dele, sem pitch e sem link; se passar contato de quem decide, registre e aborde citando quem indicou.",
    );
  }
  linhas.push(
    "Nunca garanta posição no Google, nota ou cliente. Concorrente só com prova conferida no card. Link só o real deste lead, com autorização ou pedido de qualquer pessoa (atendente/secretária inclusive, para avaliar ou encaminhar), nunca na abertura fria nem para robô/recusa/opt-out. Quem pediu recebe primeiro; feedback depois. Preço só depois de ver e interessar (ou insistência, com link antes).",
  );
  return linhas.join("\n");
}

// ─── Validador por estado (peça 8) ──────────────────────────────────────────

export interface ContextoValidacao {
  estado: EstadoAngulo;
  nomeAgente: string | null;
  fatos: FatosDoBrief;
  /** Link liberado neste turno (preço insistido / follow-up certo / D+7). */
  permiteLink?: boolean;
  /** Follow-up D+2/D+5/D+7 (link só com dor já vista ou D+7). */
  followup?: "d2" | "d5" | "d7" | null;
  dorJaMostrada?: boolean;
  precoPedido?: boolean;
  precoInsistido?: boolean;
  /** Degrau 4 só no follow-up com objeção de preço + falta de cartão/dinheiro. */
  degrau4Permitido?: boolean;
  recusou?: boolean;
  /** Encerramento claro já gravado: nenhuma mensagem nova (vigia 11:27). */
  encerrado?: boolean;
  /** Esta mensagem é a despedida única pós-recusa/encerramento, na hora. */
  despedida?: boolean;
  recadoRoboDeixado?: boolean;
  /**
   * Recado para robô/atendente repassar ao responsável sem pedido de
   * link. Se a pessoa pediu/autorizou receber (`linkAutorizado`), este
   * recado não barra o link real — quem pede recebe (dono, 29/dez).
   */
  recadoParaResponsavel?: boolean;
  humanoRespondeuDepoisDoRecado?: boolean;
  /** O link deste lead já saiu em mensagem anterior (preço pode vir sem link junto). */
  linkJaEnviado?: boolean;
  /** Abertura fria (fila, sem resposta humana): link/preço/pitch barrados. */
  aberturaFria?: boolean;
  /**
   * O responsável já confirmou que é ele (ou o assunto site/preço já foi
   * aberto por quem respondeu). `false` explícito = antes da confirmação:
   * sem pitch empurrado para atendente/humano genérico. Exceção do dono
   * (29/dez): pessoa que pede/autoriza receber o link recebe o link real
   * mesmo sem ser responsável (`linkAutorizado`), feedback depois.
   * `undefined` mantém o comportamento antigo dos outros chamadores.
   */
  donoConfirmado?: boolean;
  /** Valor que o cliente considerou justo: fecha só se >= 497 (piso). */
  valorCliente?: number | null;
  /**
   * Já se sabe quem decide (dono confirmou/disse nome, indicado) ou o
   * recado com a atendente já foi pedido: repetir pergunta pelo
   * responsável ou pedir o contato dele de novo é barrado (vigia 09:27).
   */
  naoRepetirResponsavel?: boolean;
  /**
   * Atendente que se ofereceu para tratar (vigia 10:27): pitch empurrado
   * e repetir pedido de responsável/contato seguem barrados. Se ela
   * pedir/autorizar o link, o link real sai (`linkAutorizado`).
   */
  atendenteQueTrata?: boolean;
  /**
   * Bolhas físicas da última saída do agente nesta conversa (o turno
   * anterior inteiro, na ordem). Cópia literal dela — normalizada caixa,
   * espaços e pontuação final — não sai de novo quando o lead respondeu
   * algo novo entre as duas saídas (vigia 10:27: pedido repetido palavra
   * por palavra, ela percebeu gravação e encerrou).
   */
  ultimasBolhasAgente?: readonly string[];
  /** O lead disse algo novo depois da última saída do agente. */
  leadRespondeuDesdeUltimaSaida?: boolean;
  /**
   * O lead pediu de novo (link de novo, "manda de novo", "não chegou"):
   * repetir o que ele pediu é resposta, não gravação — a guarda de cópia
   * não barra. Despedida única (`despedida`) também não é barrada.
   */
  repeticaoPedidaPeloLead?: boolean;
  /**
   * Recado já deixado (robô/menu ou atendente) e humano entrou depois
   * (vigia 13:27): deixar o mesmo recado de novo é barrado — responder
   * curto, canal/horário uma vez ou encerrar.
   */
  recadoJaDeixado?: boolean;
  /** Lead estranhou/corrigiu o nome da empresa: insistir no card é barrado. */
  nomeEstranhado?: boolean;
  /** Lead fez pergunta ("o que seria?") neste inbound: responder antes do nome. */
  duvidaDoLead?: boolean;
  /** Etapa da pesquisa (nome dado, pesquisa não mostrada): fato com número. */
  etapaPesquisa?: boolean;
  /**
   * Primeira objeção suave neste turno (dono, 16/dez 14:45): a resposta
   * tem que contornar — dor, comparar sem custo, link real (quando há e
   * ainda não foi enviado) e próximo passo com pergunta/dia. Agradecer e
   * encerrar, pedir o link do lead ou dar saída fácil é barrado. Link
   * real fica liberado neste turno mesmo sem dor mostrada antes.
   */
  objecaoSuave?: boolean;
  /** Braço A/B (mesmo freio e mesmo fato primeiro nos dois). */
  variante?: "A" | "B";
  /**
   * Link autorizado neste turno: qualquer pessoa pediu para ver, pediu
   * para enviar para ela/encaminhar ou disse sim depois do pedido de
   * permissão — responsável ou não. `false` explícito barra link mesmo
   * com dono dentro/objeção/follow-up. Preço insistido é exceção.
   */
  linkAutorizado?: boolean;
}

export interface MotivoValidacao {
  codigo: string;
  mensagem: string;
}

const ESCALA_SITE = [1497, 1197, 997, 497];
const VALORES_PERMITIDOS = new Set([
  ...ESCALA_SITE, 2000, 2500, 1422.15, 124.75, 99.75, 83.08, 41.41, 250, 49.9,
]);

function normalizarNumero(s: string): number {
  return Number(s.replace(/\./g, "").replace(",", "."));
}

function bolhas(textoMsg: string): string[] {
  return textoMsg.split(/\n\s*\n|\n/).map((b) => b.trim()).filter(Boolean);
}

const SAUDACAO = /^(bom dia|boa tarde|boa noite|ol[áa]|oi)(?=[\s!?,.:]|$)/i;

/**
 * Abreviação que não é fim de frase (vigia 16/dez: "chamar a Dra." /
 * "Raquel..." saíram em bolhas separadas). O ponto vira \u0001 antes de
 * fatiar e volta depois — nunca inventa nem apaga texto.
 */
const ABREVIACAO =
  /\b(Dra|Dr|Sra|Sr|Srta|Profa|Prof|Av|Ltda|Cia|Obs|Aprox)\.(?=\s|$)/gi;
/** Inicial maiúscula única ("Calhas E. M Funilaria") também não é fim de frase. */
const INICIAL = /\b([A-ZÀ-Þ])\.(?=\s+[A-ZÀ-Þ0-9])/g;

/** Frases de um parágrafo, sem partir número (R$ 1.497, nota 4,7), URL nem nome. */
function frasesDe(paragrafo: string): string[] {
  const protegido = paragrafo
    // Link sem ponto final colava na frase seguinte (".../exemplo/ Você só
    // paga..."): a fronteira depois da URL é fim de frase.
    .replace(/(https?:\/\/\S+)\s+(?=[A-ZÀ-Þ])/g, "$1. ")
    .replace(/https?:\/\/\S+/gi, (u) => {
      const fim = u.endsWith(".") ? "." : "";
      return (fim ? u.slice(0, -1) : u).replace(/\./g, "\u0001") + fim;
    })
    .replace(/(\d)\.(\d)/g, "$1\u0001$2")
    .replace(ABREVIACAO, "$1\u0001")
    .replace(INICIAL, "$1\u0001");
  const partes = protegido.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [protegido];
  return partes.map((f) => f.replace(/\u0001/g, ".").trim()).filter(Boolean);
}

/**
 * DIVISOR DE BOLHAS (conserto 15/dez): o modelo escreve a abertura do híbrido
 * num parágrafo só e o validador matava a abordagem válida
 * (`bolha_muitas_frases`, tenant 6 13:41) — ou ela saía numa bolha só
 * (Gabriel/Rudinei 15/dez), porque a fila manda um corpo único ao handler,
 * que não fatia. Quem divide é o código, antes de validar e de enviar:
 * frases agrupadas em bolhas curtas (máx. 2 frases, 3 na bolha de saudação
 * do desenho aprovado, máx. ~220 caracteres, 1 pergunta por bolha e a
 * pergunta de dúvida fecha sozinha). Texto já em parágrafos curtos passa
 * igual. Nunca inventa nem apaga frase.
 */
export function dividirEmBolhas(
  textoMsg: string,
  opts: { despedida?: boolean } = {},
): string {
  // Despedida pós-recusa é UMA bolha por desenho, mesmo com 3 frases.
  if (opts.despedida) return bolhas(textoMsg).join(" ");
  // Parágrafo do modelo terminando em abreviação/inicial ("...chamar a
  // Dra." / "Raquel ou o responsável...") é UM nome partido: junta com o
  // próximo antes de dividir. Só troca a quebra por espaço.
  const paragrafos: string[] = [];
  for (const paragrafo of bolhas(textoMsg)) {
    const anterior = paragrafos[paragrafos.length - 1];
    if (
      anterior !== undefined &&
      (/\b(?:Dra|Dr|Sra|Sr|Srta|Profa|Prof|Av|Ltda|Cia|Obs|Aprox)\.$/i.test(anterior) ||
        /\b[A-ZÀ-Þ]\.$/.test(anterior))
    )
      paragrafos[paragrafos.length - 1] = `${anterior} ${paragrafo}`;
    else paragrafos.push(paragrafo);
  }
  const saida: string[] = [];
  for (const paragrafo of paragrafos) {
    let atual: string[] = [];
    const fechar = () => {
      if (atual.length > 0) saida.push(atual.join(" "));
      atual = [];
    };
    for (const frase of frasesDe(paragrafo)) {
      const ehPergunta = frase.endsWith("?");
      const atualEhSaudacao = atual.length > 0 && SAUDACAO.test(atual[0] ?? "");
      const tetoFrases = atualEhSaudacao ? 3 : 2;
      const perguntasNaAtual = atual.filter((f) => f.endsWith("?")).length;
      const temLink = /https?:\/\//i.test(frase);
      const estoura =
        atual.length >= tetoFrases ||
        atual.join(" ").length + 1 + frase.length > 220 ||
        (ehPergunta && atual.length > 0 && !atualEhSaudacao) ||
        (ehPergunta && perguntasNaAtual >= 1) ||
        (temLink && atual.length > 0);
      if (estoura) fechar();
      if (frase.length > 220 && !/https?:\/\//i.test(frase)) {
        // Frase única gigante: parte por palavra sem perder texto.
        let pedaco = "";
        for (const palavra of frase.split(/\s+/)) {
          if (
            pedaco !== "" &&
            pedaco.length + 1 + palavra.length > 220 &&
            // Bolha nunca termina em título/inicial: o nome entra junto.
            !/\b(?:Dra|Dr|Sra|Sr|Srta|Profa|Prof|Av|Ltda|Cia|Obs|Aprox)\.$/i.test(pedaco) &&
            !/\b[A-ZÀ-Þ]\.$/.test(pedaco)
          ) {
            saida.push(pedaco);
            pedaco = palavra;
          } else {
            pedaco = pedaco === "" ? palavra : `${pedaco} ${palavra}`;
          }
        }
        if (pedaco !== "") atual = [pedaco];
      } else {
        atual.push(frase);
      }
      // A pergunta de dúvida é a última bolha do desenho: fecha nela.
      // A frase do link também fecha: link em bolha própria, preço depois.
      if ((ehPergunta && !SAUDACAO.test(frase)) || temLink) fechar();
    }
    fechar();
  }
  return saida.join("\n\n");
}

/**
 * Normalização da guarda anti-repetição literal: caixa, espaços (bolha
 * partida ou junta é o mesmo texto) e pontuação final. Nada além disso —
 * palavra trocada é mensagem nova e passa.
 */
export function normalizarSaidaParaComparar(textoMsg: string): string {
  return textoMsg
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?…]+$/g, "")
    .trim();
}

/** A saída nova é cópia literal da anterior (inteira ou de uma bolha dela)? */
export function ehCopiaLiteralDaUltimaSaida(
  nova: string,
  ultimasBolhas: readonly string[] | undefined,
): boolean {
  if (!ultimasBolhas || ultimasBolhas.length === 0) return false;
  const alvo = normalizarSaidaParaComparar(nova);
  if (alvo === "") return false;
  if (alvo === normalizarSaidaParaComparar(ultimasBolhas.join("\n\n"))) return true;
  return ultimasBolhas.some((b) => normalizarSaidaParaComparar(b) === alvo);
}

/**
 * Última saída do agente antes do inbound novo: as bolhas físicas
 * consecutivas logo antes das mensagens novas do lead (cada bolha é uma
 * linha no histórico — comparar só a última bolha deixaria a cópia do
 * turno inteiro passar, que foi o caso das 09:41→09:45). Sem inbound novo
 * depois da saída, `leadRespondeu` é false e a guarda não barra.
 */
export function ultimaSaidaAntesDoInboundNovo(
  messages: readonly { direction: "inbound" | "outbound"; body: string }[],
): { bolhas: string[]; leadRespondeu: boolean } {
  let i = messages.length - 1;
  let leadRespondeu = false;
  while (i >= 0 && messages[i]?.direction === "inbound") {
    if ((messages[i]?.body ?? "").trim() !== "") leadRespondeu = true;
    i -= 1;
  }
  const bolhasSaida: string[] = [];
  while (i >= 0 && messages[i]?.direction === "outbound") {
    const corpo = (messages[i]?.body ?? "").trim();
    if (corpo !== "") bolhasSaida.unshift(corpo);
    i -= 1;
  }
  return { bolhas: bolhasSaida, leadRespondeu };
}

/**
 * O lead pediu de novo o que já saiu (link de novo, "manda de novo",
 * "não chegou")? Repetir a pedido dele é resposta, não gravação.
 */
export function ehPedidoDeRepeticao(textoInbound: string): boolean {
  const t = textoInbound.toLowerCase();
  return (
    /\b(?:manda|mande|envia|envie|reenvia|reenvie|repete|repita|passa|passe)\b[^.!?\n]{0,30}\bde novo\b/.test(t) ||
    /\bde novo\b[^.!?\n]{0,30}\b(?:link|site)\b/.test(t) ||
    /\b(?:cad[êe]|qual|me passa|me manda|manda|mande|pode me enviar|pode enviar para mim|envia para mim)\s[^.!?\n]{0,20}\blink\b/.test(t) ||
    /\bn[ãa]o (?:chegou|recebi|abriu|vi)\b/.test(t) ||
    /\blink\b[^.!?\n]{0,20}\bde novo\b/.test(t)
  );
}

export function validarMensagemAngulo(
  textoMsg: string,
  ctx: ContextoValidacao,
): { ok: boolean; motivos: MotivoValidacao[] } {
  const motivos: MotivoValidacao[] = [];
  const add = (codigo: string, mensagem: string) => motivos.push({ codigo, mensagem });
  const t = textoMsg.trim();
  if (t === "") return { ok: false, motivos: [{ codigo: "vazio", mensagem: "Mensagem vazia." }] };
  const bs = bolhas(t);

  // Bolha nunca termina em título/abreviação/inicial (vigia 11:27, 4ª vez:
  // "se a Dra." / "Raquel puder me chamar"). O divisor junta parágrafos,
  // mas send_message separado furava: aqui barra e o modelo reescreve com
  // o nome inteiro na mesma bolha.
  if (
    bs.some(
      (b) =>
        /\b(?:Dra|Dr|Sra|Sr|Srta|Profa|Prof|Av|Ltda|Cia|Obs|Aprox)\.$/i.test(b) ||
        /\b[A-ZÀ-Þ]\.$/.test(b),
    )
  )
    add(
      "bolha_termina_abreviacao",
      "Bolha terminando em título/abreviação parte o nome (ex.: \"Dra.\" numa bolha e o nome na outra). Junte título e nome na mesma bolha e reescreva.",
    );

  // Cópia literal da última saída depois de o lead responder algo novo
  // (vigia 10:27): não sai — o turno reescreve UMA vez respondendo ao que
  // ele disse; persistindo, vale o padrão do validador (versão segura, e
  // se ela também for cópia o turno não envia duplicata). Despedida única
  // e repetição pedida pelo lead (link de novo) não são barradas; sem
  // resposta nova do lead entre as saídas, também não.
  if (
    ctx.leadRespondeuDesdeUltimaSaida &&
    !ctx.despedida &&
    !ctx.repeticaoPedidaPeloLead &&
    ehCopiaLiteralDaUltimaSaida(t, ctx.ultimasBolhasAgente)
  )
    add(
      "repetiu_ultima_saida",
      "Você repetiu palavra por palavra a sua mensagem anterior, e o lead já respondeu algo novo depois dela: isso soa como gravação. Não repita — responda ao que ele acabou de dizer, siga um caminho novo da etapa ou encerre curto.",
    );

  // Cumprimento sozinho mata a conversa (Head Office/Dra. Priscila, 15/dez):
  // primeira bolha já avança — cumprimento + pergunta na mesma resposta.
  if (
    !ctx.despedida &&
    !ctx.recadoParaResponsavel &&
    /^(ol[áa]|oi|bom dia|boa tarde|boa noite)[\s!?,.]*((tudo bem|como vai)[\s!?,.]*)?(obrigad[oa]( pela resposta| pelo retorno)?[\s!.]*)?$/i.test(t)
  )
    add("cumprimento_sozinho", "Não mande só cumprimento: avance na mesma resposta com a próxima pergunta do roteiro (responsável, nome, dor ou link, conforme a etapa).");

  // Forma não mata (diagnóstico 15/dez): quem divide em bolhas curtas é o
  // código (`dividirEmBolhas`); o validador só barra mentira provada/dano.
  if (ctx.despedida && bs.length > 1)
    add("despedida_longa", "Despedida pós-recusa é uma bolha só.");

  // 7/8. Recusa = parada única; robô = um recado e silêncio.
  if (ctx.recusou && !ctx.despedida)
    add("apos_recusa", "O lead recusou: nenhuma mensagem nova nesta abordagem.");
  // Encerramento claro = parada única igual (vigia 11:27): despedida curta
  // só na hora; "fico no aguardo" depois é insistência e não sai.
  if (ctx.encerrado && !ctx.despedida)
    add("apos_encerramento", "O lead encerrou a conversa: nenhuma mensagem nova, nada de ficar no aguardo.");
  if (ctx.despedida && /fico no aguardo|aguardando (?:o )?retorno|se puder me chamar/i.test(t))
    add("despedida_insistente", "Despedida não deixa porta de insistência: nada de \"fico no aguardo\" nem \"se puder me chamar\". Agradeça curto e encerre.");
  // Dúvida humana depois da automática (vigia 16:27, Jump): pergunta
  // direta sobre o assunto é humano dentro — nunca silêncio de robô.
  if (ctx.recadoRoboDeixado && !ctx.humanoRespondeuDepoisDoRecado && !ctx.duvidaDoLead)
    add("segundo_recado_robo", "Recado ao robô/menu já foi deixado: silêncio até um humano responder.");

  // 2. Link só após a dor / preço insistido / follow-up certo, e só o do lead.
  const urls = t.match(/https?:\/\/\S+/gi) ?? [];
  const aberturaFria =
    ctx.aberturaFria ??
    (ctx.estado === 0 && ctx.followup == null && !ctx.precoPedido && !ctx.precoInsistido);
  const linkLiberado =
    // Quem pede recebe (29/dez): pedido/autorização da pessoa vence o
    // recado para responsável/atendente. Abertura fria, recusa e
    // encerramento continuam barrando; robô não autoriza (classificador
    // e turno não marcam linkAutorizado para robô).
    (!ctx.recadoParaResponsavel || ctx.linkAutorizado === true) &&
    !(ctx.recadoRoboDeixado && !ctx.humanoRespondeuDepoisDoRecado) &&
    !aberturaFria &&
    !ctx.recusou &&
    !ctx.encerrado &&
    !(ctx.objecaoSuave && ctx.linkAutorizado !== true) &&
    (ctx.linkAutorizado === true ||
      ctx.permiteLink === true ||
      ctx.precoInsistido === true ||
      // Chamadores antigos sem o campo: mantém o comportamento anterior.
      (ctx.linkAutorizado === undefined &&
        (ctx.estado >= 1 || ctx.precoPedido === true)));
  for (const url of urls) {
    const limpa = url.replace(/[).,;]+$/, "");
    if (!linkLiberado)
      add("link_fora_de_estado", "Link sem autorização: tire o link, peça permissão em bolha curta e espere a resposta. Quem pedir/autorizar recebe; recusa/opt-out e robô nunca recebem.");
    else if (!ctx.fatos.siteUrl || limpa !== ctx.fatos.siteUrl.replace(/[).,;]+$/, ""))
      add("link_de_outro_lead", "Só o link do site deste lead pode sair; qualquer outra URL é proibida.");
  }

  // 3. Site criado: mentira é afirmar sem site deste lead no brief, citar na
  // abertura fria/recado, ou anunciar no Estado 2+ sem o link junto. Na etapa
  // da solução (dono dentro, dor reconhecida) anunciar a base sem custo ANTES
  // do link é o roteiro: o link sai quando ele pede para ver.
  const afirmaSite =
    /\b(criei|montei|preparei|fiz)\b[^.!?\n]{0,40}\b(site|pr[ée]via)\b/i.test(t) ||
    /\b(criei|montei|preparei)\s+um\b[^.!?\n]{0,40}\bpara ele ver\b/i.test(t);
  if (afirmaSite && !ctx.fatos.siteUrl)
    add("site_sem_link", "Não afirme que criou site: não há link deste lead no brief.");
  else if (afirmaSite && ctx.recadoParaResponsavel && ctx.linkAutorizado !== true)
    add("recado_com_pitch", "Recado sem pedido de link é só pedir o responsável ou o contato dele: sem pitch, sem site, sem link, sem preço. Se a pessoa pediu/autorizou, mande o link real e peça feedback depois.");
  else if (afirmaSite && aberturaFria)
    add("site_na_abertura", "Na abertura só peça o responsável pela empresa: sem pitch, sem site, sem link, sem preço.");
  else if (
    afirmaSite &&
    urls.length === 0 &&
    !ctx.linkJaEnviado &&
    ctx.linkAutorizado === true &&
    ctx.fatos.siteUrl
  )
    add("site_sem_link_junto", `Ele autorizou ver: mande o link real junto, em bolha própria: ${ctx.fatos.siteUrl} — e peça feedback sincero.`);

  // Recado sem pitch também sem afirmar site: link/preço/palavra "site" vazam pitch.
  if (ctx.recadoParaResponsavel && ctx.linkAutorizado !== true && !afirmaSite && (urls.length > 0 || /\bsite\b|R\$/i.test(t)))
    add("recado_com_pitch", "Recado sem pedido de link é só pedir o responsável ou o contato dele: sem pitch, sem site, sem link, sem preço. Se a pessoa pediu/autorizou, mande o link real e peça feedback depois.");

  // Pitch antes do responsável confirmar (vigia 16/dez): quem respondeu
  // ainda não confirmou ser o dono (atendente, humano genérico perguntando
  // "sobre o que seria?") — antes disso é só "perfil no Google". Site já
  // criado/base é o Passo 4, com o dono dentro. Recado já tem motivo
  // próprio acima; `undefined` mantém os chamadores antigos.
  if (
    (ctx.donoConfirmado === false ||
      (ctx.atendenteQueTrata && ctx.donoConfirmado !== true)) &&
    (!ctx.recadoParaResponsavel || ctx.linkAutorizado === true) &&
    // Quem pediu/autorizou receber não é pitch empurrado (Amízia, 29/dez):
    // atendente/secretária recebe o link real e feedback vem depois.
    ctx.linkAutorizado !== true &&
    // Objeção suave abre o assunto site por quem respondeu (igual "já tem
    // site"): o contorno com dor/link não é pitch antes do responsável.
    !ctx.objecaoSuave
  ) {
    const semUrls = t.replace(/https?:\/\/\S+/gi, " ");
    const pitch =
      afirmaSite ||
      /\bsite\b/i.test(semUrls) ||
      /\bj[áa]\s+(?:criei|montei|preparei|fiz|criad[oa]|pront[oa])\b/i.test(semUrls) ||
      /\bbase\b[^.!?\n]{0,30}\b(?:pronta|criada|sem custo)\b/i.test(semUrls) ||
      urls.length > 0;
    if (pitch)
      add(
        "pitch_antes_responsavel",
        "Pitch empurrado antes de a pessoa pedir: sem palavra \"site\", sem site já criado/base e sem link. Responda ao que ela disse e confirme o responsável — mas se ela pedir/autorizar receber, mande o link real na hora, sem exigir responsável, e peça feedback depois.",
      );
  }

  // Repetição do responsável/contato quando já se sabe quem decide ou o
  // recado já foi pedido (vigia 09:27: atendente ouvia o mesmo pedido em
  // todo turno; indicado ouvia "falo com o responsável?" depois de "é você
  // quem decide").
  if (
    (ctx.naoRepetirResponsavel || ctx.atendenteQueTrata) &&
    (/falo com o respons[áa]vel|quem [ée] o respons[áa]vel|quem decide a[íi]|consegue chamar o respons[áa]vel|chamar o respons[áa]vel|chamar (?:a|o) (?:dra?\.?|sra?\.?|respons[áa]vel|dona|dono)\b|chamar (?:ela|ele) aqui|passar o contato (?:dele|dela|do respons[áa]vel|da respons[áa]vel|do dono|da dona)|contato do respons[áa]vel|telefone do respons[áa]vel|whats(?:app)? do respons[áa]vel|me passa o (?:contato|telefone|n[úu]mero)/i.test(t))
  )
    add(
      "repetiu_responsavel",
      "Já se sabe quem decide ou o recado já foi pedido: nunca pergunte de novo pelo responsável nem peça o contato dele. Agradeça curto e encerre, ou avance na etapa (apresentação, pesquisa, dor, link).",
    );

  // Recado repetido para atendente que se ofereceu (vigia 13:27, Daniela):
  // o recado já tinha sido deixado ao robô e saiu de novo para ela, que
  // recusou. Recado é um só, para quem quer que seja.
  if (
    ctx.recadoJaDeixado &&
    /(?:deixo|deixar|deixando|posso deixar|quer que eu deixe)\b[^.!?\n]{0,30}\brecado\b|\brecado para (?:o|a|ele|ela)\b/i.test(t)
  )
    add(
      "recado_repetido",
      "O recado já foi deixado (ao robô ou à atendente): nunca deixe o mesmo recado de novo. Responda curto ao que ela perguntou (só perfil no Google), pergunte uma vez o melhor canal ou horário, ou agradeça e encerre.",
    );
  // Fato real para atendente (vigia 13:27): nota/avaliações são do Passo 2,
  // com o dono dentro. Para atendente é só perfil no Google.
  if (
    (ctx.donoConfirmado === false || (ctx.atendenteQueTrata && ctx.donoConfirmado !== true)) &&
    !ctx.recadoParaResponsavel &&
    ctx.linkAutorizado !== true &&
    (/\bnota\s*\d/i.test(t) || /\d[\d.]*\s*avalia[çc][õo]es/i.test(t) || /bem avaliado/i.test(t))
  )
    add(
      "fato_para_atendente",
      "Nota, avaliações e \"bem avaliado\" sem a pessoa pedir o link são pitch empurrado para atendente: tire o fato e responda curto. Se ela pedir/autorizar, mande o link real e peça feedback depois.",
    );
  // Fato fraco (vigia 14:27, Eduardo): nome dado, card TEM nota/número e a
  // pesquisa saiu só "bem avaliado" — fato real é o número exato do card.
  if (
    (ctx.etapaPesquisa || ctx.donoConfirmado === true) &&
    (ctx.fatos.nota || ctx.fatos.avaliacoes) &&
    /bem avaliado/i.test(t) &&
    !/\bnota\s*\d/i.test(t) &&
    !/\d[\d.]*\s*avalia[çc][õo]es/i.test(t)
  )
    add(
      "fato_fraco_sem_numero",
      `Fato fraco: o card tem ${[ctx.fatos.nota ? `nota ${ctx.fatos.nota}` : null, ctx.fatos.avaliacoes ? `${ctx.fatos.avaliacoes} avaliações` : null].filter(Boolean).join(" e ")} — cite o número exato na pesquisa, nunca só "bem avaliado".`,
    );
  // FATO PRIMEIRO (22/dez): na etapa da pesquisa, citar pelo menos 2 fatos
  // reais do card (nome/cidade/segmento/nota/reviews) ANTES de site ou
  // concorrente. Genérico não passa quando o card tem fato.
  if (ctx.etapaPesquisa && !ctx.despedida) {
    const disponiveis = fraseFatosReais(ctx.fatos.empresa, ctx.fatos).tipos;
    const citados = tiposFatoCitados(t, ctx.fatos.empresa, ctx.fatos);
    const exigidos = Math.min(2, disponiveis.length);
    if (exigidos > 0 && citados.length < exigidos)
      add(
        "fato_nao_citado",
        `Cite fato real do card antes de falar de site: ${fraseFatosReais(ctx.fatos.empresa, ctx.fatos).texto}. Nome, cidade, nota/reviews e serviço/categoria do card — genérico não passa.`,
      );
    const posSite = t.search(/\bsite\b|concorrente/i);
    if (posSite >= 0 && citados.length > 0) {
      const antes = tiposFatoCitados(t.slice(0, posSite), ctx.fatos.empresa, ctx.fatos);
      if (antes.length < exigidos)
        add(
          "fato_depois_do_site",
          "Fato real vem ANTES de site/concorrente: abra com nome, cidade, nota/reviews e serviço do card, só depois fale de site.",
        );
    }
  }
  // Sem número no card, "bem avaliado" é fato fingido.
  if (/bem avaliado/i.test(t) && !ctx.fatos.nota && !ctx.fatos.avaliacoes && !ctx.despedida)
    add(
      "fato_sem_numero_no_card",
      "O card não tem nota nem nº de avaliações: não diga \"bem avaliado\" nem invente número; diga só que achou o perfil no Google.",
    );
  // Pergunta do nome repetida sem responder a dúvida (vigia 14:27, Edison).
  if (
    ctx.duvidaDoLead &&
    /como [ée] (?:o )?seu nome|qual (?:[ée] )?(?:o )?seu nome|seu nome mesmo/i.test(t) &&
    !/perfil[^.!?\n]{0,40}google|vi o perfil|pesquisando|ajudo empresas/i.test(t)
  )
    add(
      "nome_sem_responder_duvida",
      "Ele fez uma pergunta em vez de dar o nome: responda a dúvida curto primeiro (quem você é e que viu o perfil da empresa no Google) e só então pergunte o nome uma vez. Nunca repita só a pergunta do nome.",
    );
  // Insistir no nome do card depois de estranhado (vigia 13:27, PORTOSUL):
  // nunca é certo, com ou sem estado gravado.
  if (
    /\bn[ãa]o,?\s+[ée]\s+(?:com\s+)?(?:a|o)?\s*[^.!?\n]{2,50}\bmesmo\b/i.test(t) ||
    (ctx.nomeEstranhado && /\b(?:nome certo [ée]|o nome [ée]|se chama)\b[^.!?\n]{0,50}\bmesmo\b/i.test(t))
  )
    add(
      "insistiu_nome_card",
      "Ela estranhou o nome da empresa: nunca insista no nome do card nem corrija ela. Peça desculpa curto, aceite o nome que ela disse, confirme se é a mesma empresa do perfil no Google e use o nome dela daqui para frente.",
    );
  // Saída fácil (vigia 13:27, Kevin; antes Luiz): pedir link para conferir
  // e sumir mata dono que avançou até o fato real.
  if (
    /n[ãa]o te incomodo mais|n[ãa]o incomodo mais|se estiver tudo certo/i.test(t) ||
    /se mudar de ideia|qualquer coisa (?:me chama|[ée] s[óo] chamar)|fico [àa] disposi[çc][ãa]o|quando precisar[^.!?\n]{0,30}me chama/i.test(t)
  )
    add(
      "saida_facil",
      "Nunca dê saída fácil genérica: na objeção, a saída é só \"se preferir, encerro por aqui\" junto do pedido de permissão para mostrar sem custo.",
    );
  // Primeira objeção suave (dono, 16/dez 14:45): aceitar como fim é o
  // defeito. O contorno precisa de dor + comparar sem custo + link real
  // (quando há e ainda não saiu) + próximo passo com pergunta/dia.
  if (ctx.objecaoSuave && !ctx.despedida) {
    if (
      /\bme (?:manda|mande|passa|passe|envia|envie)\b[^.!?\n]{0,25}\blink\b|\bqual (?:[ée] )?(?:o )?(?:link|site) de voc[êe]s\b|\bmanda o link (?:do|de) (?:seu|voc[êe]s)\b/i.test(t)
    )
      add(
        "pediu_link_do_lead",
        "Nunca peça o link do site dele: peça permissão para mostrar o seu, sem mandar link ainda.",
      );
    const temComparar = /sem custo|comparar|refer[êe]ncia|ver sem/i.test(t);
    const pedePermissao =
      /posso te (?:mandar|mostrar|enviar)|quer que eu (?:mande|mostre|envie)|posso mandar/i.test(t);
    const temSaida = /encerro por aqui|se preferir/i.test(t);
    if (!temComparar || !pedePermissao || !temSaida) {
      const faltou = [
        !temComparar ? "mostrar sem custo para ver/comparar" : null,
        !pedePermissao ? "pedir permissão (posso te mostrar?)" : null,
        !temSaida ? "saída fácil se preferir encerrar" : null,
      ].filter(Boolean).join(", ");
      add(
        "aceitou_objecao",
        `Objeção suave não recebe link empurrado: valide, ofereça mostrar sem custo só como referência, peça permissão e deixe a saída — faltou ${faltou}. Sem link nesta resposta.`,
      );
    }
  }

  // Negar o site que o card confirma (Luiz, elétrica, 16/dez): o card
  // dizia tem_site sim + site_atual_url e o agente afirmou "não achei o
  // site" duas vezes, oferecendo a saída. Contra o card é mentira provada.
  if (
    ctx.fatos.temSite === true &&
    !ctx.despedida &&
    /n[ãa]o (?:achei|encontrei|consegui encontrar)[^.!?\n]{0,30}\bsite\b|voc[êe]s (?:ainda )?n[ãa]o t[êe]m site|n[ãa]o t[êe]m site hoje|sem site mesmo/i.test(t)
  )
    add(
      "negou_site_do_card",
      "O card confirma que ele JÁ TEM site: nunca diga que não achou site nem pergunte se têm site. Reconheça o site atual sem falar mal dele, cite o fato real e peça permissão para comparar sem custo, sem link ainda.",
    );

  // 4. Sem promessa de topo.
  if (/primeiro lugar|topo do google|topo das buscas|garant\w+[^.!?\n]{0,40}(google|topo|primeiro|ranking|posi[çc][ãa]o|nota|cliente|venda|resultado|aluno)|ranking[^.!?\n]{0,20}garant/i.test(t))
    add("promessa_de_topo", "Nunca garanta posição, nota, cliente ou resultado; fale em autoridade e chance com o tempo.");

  // 5. Fato bate com o brief: nota, avaliações, posição, concorrente.
  const notaCitada = t.match(/nota\s*(\d+[.,]\d)|\b(\d+[.,]\d)\s*(?:no google|de nota|★|\*)/i);
  if (notaCitada) {
    const citada = (notaCitada[1] ?? notaCitada[2] ?? "").replace(".", ",");
    const doBrief = (ctx.fatos.nota ?? "").replace(".", ",");
    if (!doBrief || !doBrief.includes(citada))
      add("nota_fora_do_brief", `Nota citada (${citada}) não bate com o brief${doBrief ? ` (${doBrief})` : " (sem nota conferida)"}: use só o dado do brief ou não cite número.`);
  }
  const avalCitadas = t.match(/(\d[\d.]*)\s*avalia[çc][õo]es/i);
  if (avalCitadas) {
    const citadas = (avalCitadas[1] ?? "").replace(/\./g, "");
    const doBrief = (ctx.fatos.avaliacoes ?? "").replace(/\D/g, "");
    if (!doBrief || citadas !== doBrief)
      add("avaliacoes_fora_do_brief", "Número de avaliações citado não bate com o brief: use só o dado conferido ou não cite.");
  }
  if (/quem aparece primeiro|aparece primeiro|primeiro na busca|primeiros? (?:no|do) google/i.test(t))
    add("posicao_sem_dado", "Posição na busca sem dado no brief é invenção: tire essa afirmação.");
  if (
    ctx.fatos.concorrenteNaoConferido &&
    t.toLowerCase().includes(ctx.fatos.concorrenteNaoConferido.toLowerCase())
  )
    add("concorrente_nao_conferido", "Concorrente citado não está conferido no card: não cite concorrente nenhum, nem genérico.");
  // CONCORRENTE SÓ COM PROVA (22/dez): sem conferido, nem genérico.
  if (
    !ctx.fatos.concorrenteConferido &&
    !ctx.despedida &&
    /concorrente|outra empresa[^.!?\n]{0,40}(?:site|aparece)|quem aparece (?:melhor|antes)|cai(?:r)? em quem|fica(?:r)? atr[áa]s/i.test(t)
  )
    add(
      "concorrente_sem_prova",
      "Concorrente só com prova conferida no card. Sem prova, tire concorrente/genérico e fale do fato real: quem procura no Google e não acha vocês não tem como chamar vocês.",
    );

  // 6. Nome certo: o do tenant, nunca Franz fixo em SDR de outro tenant.
  if (ctx.nomeAgente) {
    const primeiro = ctx.nomeAgente.trim().split(/\s+/)[0] ?? "";
    const apresentacao = t.match(/\b(?:sou o|sou a|aqui é o|aqui é a|meu nome é)\s+([A-ZÀ-Þ][\wÀ-ÿ]+)/i);
    if (apresentacao && apresentacao[1]?.toLowerCase() !== primeiro.toLowerCase())
      add("nome_errado", `Apresente-se como ${ctx.nomeAgente} (nome configurado do tenant), nunca outro nome.`);
    // Dono 14/dez 18:34: apresentação só com o nome, sem "da FraLib" depois.
    if (/\b(?:sou o|sou a|aqui é o|aqui é a)\s+[A-ZÀ-Þ][\wÀ-ÿ]+(?:\s+[A-ZÀ-Þ][\wÀ-ÿ]+)?\s*,?\s+da\s+fralib\b/i.test(t))
      add("apresentacao_com_marca", `Apresente-se só como ${ctx.nomeAgente}, sem "da FraLib" depois.`);
    if (primeiro.toLowerCase() !== "franz" && /\bfranz\b/i.test(t))
      add("nome_errado", `Nunca use "Franz" neste tenant: seu nome é ${ctx.nomeAgente}.`);
  }

  // 9. Preço na ordem/escala; plano nunca parcelado; escada nunca inteira.
  const valores = [...t.matchAll(/R\$\s*([\d.]+(?:,\d{2})?)/g)].map((m) => normalizarNumero(m[1] ?? "0"));
  const daEscala = valores.filter((v) => ESCALA_SITE.includes(v));
  if (new Set(daEscala).size >= 3)
    add("escada_inteira", "Nunca ofereça a escada de preços inteira: um degrau por vez.");
  for (const v of valores) {
    if (v > 0 && v < 497 && v !== 250 && v !== 49.9)
      add("preco_abaixo_piso", `R$ ${v} está abaixo do piso de R$ 497: não feche abaixo do piso.`);
    else if (!VALORES_PERMITIDOS.has(v) && !(ctx.valorCliente != null && ctx.valorCliente >= 497 && v === ctx.valorCliente))
      add("preco_fora_da_escala", `Valor R$ ${v} fora da régua do site (âncora 2.000–2.500; oficial 1.497, degraus 1.197/997, piso 497; ou o valor justo que ele disse, se >= 497): corrija.`);
  }
  if (/\b(97|197)\b[^.!?\n]{0,30}(12x|parcel)/i.test(t) || /12x[^.!?\n]{0,30}\b(97|197)\b/i.test(t))
    add("plano_parcelado", "Preço de plano é por mês, nunca parcelado; parcelamento é só do site.");
  if ((valores.includes(250) || valores.includes(49.9)) && !ctx.degrau4Permitido)
    add("degrau4_fora_de_hora", "R$ 250 + R$ 49,90/mês é só última cartada no follow-up com objeção de preço e falta de cartão/dinheiro.");
  if (valores.length > 0 && ctx.estado === 0 && !ctx.precoPedido && !ctx.precoInsistido && ctx.followup == null)
    add("preco_na_abertura", "Preço não entra na primeira mensagem: peça o responsável com curiosidade.");
  if (
    daEscala.length > 0 &&
    ctx.estado < 2 &&
    !ctx.precoPedido &&
    !ctx.precoInsistido &&
    ctx.followup == null
  )
    add(
      "preco_antes_do_link",
      "Preço da escala só depois de ver e interessar, ou se ele perguntar o preço.",
    );
  // Link antes do preço também quando o preço pode sair: sem link já
  // enviado, a bolha do link vem ANTES da bolha do preço na mesma resposta.
  if (
    daEscala.length > 0 &&
    !ctx.linkJaEnviado &&
    ctx.followup == null &&
    (ctx.linkAutorizado === true || ctx.precoPedido === true || ctx.precoInsistido === true)
  ) {
    const posPreco = t.search(/R\$\s*[\d.]+/);
    const posLink = t.search(/https?:\/\//i);
    if (posLink === -1 && ctx.fatos.siteUrl)
      add(
        "preco_antes_do_link",
        `Mande o link antes do preço, em bolha própria: ${ctx.fatos.siteUrl} — e o preço na bolha seguinte.`,
      );
    else if (posLink > posPreco)
      add("preco_antes_do_link", "A bolha do link vem antes da bolha do preço: troque a ordem.");
  }
  // Âncora sem link também é preço sem o site na frente (híbrido: âncora + link).
  if (
    valores.some((v) => v === 2000 || v === 2500) &&
    urls.length === 0 &&
    !ctx.linkJaEnviado &&
    ctx.fatos.siteUrl &&
    linkLiberado &&
    (ctx.linkAutorizado === true || ctx.precoPedido === true || ctx.precoInsistido === true)
  )
    add(
      "preco_antes_do_link",
      `Depois da âncora vai o link, em bolha própria: ${ctx.fatos.siteUrl} — e pergunte o que achou.`,
    );

  // Uma porta (dono, 16/dez 17:03): validador só barra mentira provada ou
  // parada violada. Forma/etapa (cumprimento, bolha, link fora de estado,
  // preço antes do link, saída fácil...) não veta mais — quem julga é o
  // histórico, e veto de forma era a trava que zerava link/preço.
  const MENTIRA_PROVADA = new Set([
    "link_de_outro_lead", "nota_fora_do_brief", "avaliacoes_fora_do_brief",
    "negou_site_do_card", "preco_abaixo_piso", "preco_fora_da_escala",
    "promessa_de_topo", "concorrente_nao_conferido", "apos_recusa",
    "apos_encerramento", "segundo_recado_robo", "repetiu_ultima_saida",
    "recado_com_pitch", "pitch_antes_responsavel", "fato_para_atendente",
    "nome_errado", "apresentacao_com_marca", "aceitou_objecao",
    "saida_facil", "pediu_link_do_lead", "repetiu_responsavel",
    "recado_repetido", "site_na_abertura", "link_fora_de_estado",
    "preco_na_abertura", "cumprimento_sozinho", "escada_inteira",
    "despedida_insistente", "fato_sem_numero_no_card",
    "concorrente_sem_prova", "fato_nao_citado", "fato_depois_do_site", "fato_fraco_sem_numero",
  ]);
  const filtrados = motivos.filter((m) => MENTIRA_PROVADA.has(m.codigo));
  return { ok: filtrados.length === 0, motivos: filtrados };
}

/**
 * Versão segura que AVANÇA quando o modelo insiste no veto (2º veto nunca
 * mata em silêncio, 15/dez): texto determinístico da etapa, só fato do brief,
 * sem pitch para robô/recusa. Passa no próprio validador.
 */
export function mensagemSeguraAngulo(input: {
  nomeAgente: string | null;
  estado: EstadoDesfechoAngulo | null;
  fatos: FatosDoBrief;
  recadoParaResponsavel?: boolean;
  despedida?: boolean;
  variante?: "A" | "B";
}): string {
  const variante = input.variante ?? input.estado?.variante_sdr ?? "A";
  const fatoFrase = fraseFatosReais(input.fatos.empresa, input.fatos);
  const e = input.estado;
  const link = input.fatos.siteUrl;
  if (e?.encerrado_em && !e?.recusou_em)
    return "Entendido, obrigado pelo retorno. Tudo de bom para vocês!";
  if (input.despedida || e?.recusou_em)
    return "Entendido, obrigado pelo retorno. Não te chamo mais por aqui. Tudo de bom para vocês!";
  // Quem pede recebe (29/dez): segura manda o link real mesmo para
  // atendente/secretária que vai encaminhar; feedback depois do link.
  if (e?.quer_ver_em && link && !e?.link_enviado_em)
    return `Claro, te mando para você ver sem custo:\n\n${link}\n\nMe conta com sinceridade: o que achou e o que mudaria?`;
  // Atendente que trata (vigia 10:27): aceita o caminho dela e deixa UM
  // recado curto sobre o perfil no Google, sem pitch e sem pedir de novo
  // para chamar o responsável nem o contato dele. Recado já deixado:
  // agradece curto e encerra.
  if (e?.nome_estranhado_em && !e?.dono_confirmado_em)
    return e.nome_correto_empresa
      ? `Desculpa pela confusão! Então é a ${e.nome_correto_empresa}, certo? É a mesma empresa do perfil no Google?`
      : "Desculpa pela confusão! Como é o nome certo aí? É a mesma empresa do perfil no Google?";
  // Contorno da primeira objeção suave (dono, 16/dez 14:45): reconhecer,
  // dor, comparar sem custo, link real quando há (sem inventar quando não
  // há) e próximo passo. Passa no validador com `objecaoSuave`.
  if (
    (e?.objecao_em || e?.ja_tem_site_em || e?.site_em_criacao_em) &&
    !e?.objecao_contornada_em
  ) {
    const tipo = e?.objecao_tipo ?? (e?.ja_tem_site_em ? "ja_tem_site" : "site_em_criacao");
    const reconhece =
      tipo === "ja_tem_site"
        ? "Entendo, vocês já têm site."
        : tipo === "site_em_criacao"
          ? "Entendi, o site de vocês já está em criação. Quando o de vocês entra no ar?"
          : tipo === "nao_precisa"
            ? "Entendo você dizer que não precisa."
            : tipo === "resposta_vaga"
              ? input.fatos.temSite === true
                ? `Boa pergunta! ${fatoFrase.texto ? `Vi ${fatoFrase.texto}` : "Vi o perfil de vocês no Google"} e vi que vocês já têm site.`
                : "Entendi, está tudo certo por aí."
              : "Entendo você não querer agora.";
    const fato = fatoFrase.texto ? `Vi ${fatoFrase.texto}. ` : "";
    if (e?.link_enviado_em)
      return `${reconhece}\n\n${fato}Compara sem custo no link que te mandei, sem compromisso de fechar. O que você achou?`;
    return `${reconhece}\n\n${fato}Posso te mostrar a versão pronta só como referência para o futuro, sem custo para ver? Se preferir, encerro por aqui.`;
  }
  // Dúvida nunca fica sem resposta (vigia 16:27): segura responde curto
  // mesmo depois do recado ao robô; nome já dado não é perguntado de novo.
  if (e?.duvida_em && !e?.duvida_respondida_em)
    return e.dono_nome
      ? `Boa pergunta, ${e.dono_nome}! Sou ${input.nomeAgente ?? "o agente"}. Vi o perfil da empresa de vocês no Google e queria falar com você sobre isso.`
      : `Boa pergunta! Sou ${input.nomeAgente ?? "o agente"}. Vi o perfil da empresa de vocês no Google e queria falar com o responsável sobre isso.\n\nComo é o seu nome?`;
  if (e?.atendente_que_trata_em && !e?.dono_confirmado_em)
    return e.recado_atendente_em || e.recado_robo_em
      ? "Perfeito, obrigado! É sobre o perfil da empresa no Google. Qual o melhor horário para falar com o responsável?"
      : "Perfeito, obrigado por tratar comigo! Deixo um recado curto: queria falar sobre o perfil da empresa no Google. Pode repassar, por favor?";
  // Recado já pedido: segura agradece e encerra, nunca pede de novo.
  if (e?.recado_atendente_em && !e?.dono_confirmado_em)
    return "Obrigado! Fico no aguardo por aqui.";
  if (input.recadoParaResponsavel)
    return "Olá! Pode me passar o contato do responsável, por favor? Queria falar direto com ele.";
  if ((e?.preco_pedido_em || e?.preco_insistido_em) && link && !e?.link_enviado_em)
    return `Te mando primeiro para você ver sem custo:\n\n${link}\n\nUm site assim no mercado fica entre R$ 2.000 e R$ 2.500. Aqui é R$ 1.497 em até 12x sem juros, e você só paga depois de aprovar do seu jeito. O que achou?`;
  if (e?.dono_nome && !e?.pesquisa_mostrada_em) {
    const fato = fatoFrase.texto ? `vi ${fatoFrase.texto}` : "vi o perfil de vocês no Google";
    if (input.fatos.temSite === true)
      return `${e.dono_nome}, ${fato} e vi que vocês já têm site.\n\nEle traz cliente novo pelo Google?`;
    return `${e.dono_nome}, ${fato}, mas não achei site de vocês.\n\nÉ isso mesmo?`;
  }
  if (e?.confirmou_sem_site_em || e?.dor_confirmada_em || e?.solucao_apresentada_em) {
    if (variante === "B")
      return "Sei que oferta de site virou mensagem repetida. Por isso não vim vender promessa: montei uma versão com os dados de vocês para você julgar pronta.\n\nVer não custa. Só tem custo se decidir publicar. Posso te mostrar?";
    if (e?.dor_confirmada_em || e?.solucao_apresentada_em)
      return "Já deixei uma base pronta com os dados públicos de vocês, sem custo para ver e comparar.\n\nEla melhora com logo, cores e fotos de vocês. Posso te mandar o link?";
    const servico = input.fatos.segmento ?? "esse serviço";
    const cidade = input.fatos.cidade ? ` em ${input.fatos.cidade}` : "";
    return `Quem procura ${servico}${cidade} no Google e não acha site de vocês não tem como chamar vocês.\n\nHoje cliente novo chega mais por indicação ou pelo Google?`;
  }
  if (e?.dono_confirmado_em && !e?.dono_nome)
    return fatoFrase.texto
      ? `Prazer! Sou ${input.nomeAgente ?? "o agente"}. Vi ${fatoFrase.texto}.\n\nComo é o seu nome?`
      : `Prazer! Sou ${input.nomeAgente ?? "o agente"}. Como é o seu nome?`;
  if ((e?.gostou_em || e?.preco_pedido_em) && e?.link_enviado_em)
    return "Um site assim no mercado fica entre R$ 2.000 e R$ 2.500. Aqui é R$ 1.497 em até 12x sem juros ou 5% à vista no Pix, com domínio e hospedagem de 1 ano. Você só paga depois de deixar do seu jeito e aprovar.\n\nPrefere parcelado ou à vista?";
  if (e?.indicado_por)
    return `Obrigado pela resposta! ${e.indicado_por} me passou seu contato dizendo que é você quem decide. Posso te contar rapidinho o motivo?`;
  if (e?.dono_confirmado_em || e?.dono_nome)
    return `Prazer! Sou ${input.nomeAgente ?? "o agente"}. Posso te contar rapidinho o que eu vi do perfil de vocês no Google?`;
  return "Obrigado pela resposta! Falo com o responsável pela empresa?";
}

// ─── Estado por desfecho: leitura/escrita e classificação do inbound ───────

export interface ContextoAnguloLead {
  leadId: string;
  custom: Record<string, unknown>;
  fatos: FatosDoBrief;
  estado: EstadoDesfechoAngulo | null;
  /**
   * Indicado: o estado mora no CONTATO indicado (custom_fields), não no
   * card da empresa — senão o patch do indicado vaza para a conversa da
   * empresa e o card do indicado nasce vazio sem contexto SDR (vigia 09:27).
   */
  contatoIdEstado?: string;
}

/** Lead mais recente do contato (mesma regra do bloco do negócio). Nunca lança. */
export async function carregarContextoAnguloPorContato(
  pool: Pick<pg.Pool, "query">,
  organizationId: string,
  contactId: string,
): Promise<ContextoAnguloLead | null> {
  try {
    const { rows } = await pool.query<{
      id: string;
      title: string | null;
      custom_fields: Record<string, unknown> | null;
    }>(
      `select id, title, custom_fields from crm_leads
        where organization_id = $1 and contact_id = $2
        order by updated_at desc limit 1`,
      [organizationId, contactId],
    );
    const row = rows?.[0];
    const custom = row?.custom_fields ?? {};
    if (row && ehContextoSdr(custom)) {
      return {
        leadId: row.id,
        custom,
        fatos: { ...fatosDoBrief(custom), empresa: row.title },
        estado: lerEstadoAngulo(custom),
      };
    }
    // INDICADO (vigia 09:27): o item da fila aponta lead=empresa de origem
    // e contato=indicado; o card do indicado nasce vazio (sem site_url nem
    // estado) e o contexto SDR vinha null — sem roteiro, sem validador, sem
    // indicação. Resolve pelo item: site/dados da empresa, estado do
    // contato indicado (sintetizado da indicação enquanto não gravado).
    const item = await pool.query<{
      lead_id: string;
      site_url: string | null;
      indicacao: Record<string, unknown> | null;
      empresa_custom: Record<string, unknown> | null;
      empresa_title: string | null;
      contato_custom: Record<string, unknown> | null;
      contato_nome: string | null;
    }>(
      `select q.lead_id, q.site_url, q.indicacao,
              l.custom_fields as empresa_custom, l.title as empresa_title,
              c.custom_fields as contato_custom,
              coalesce(c.name, c.display_name) as contato_nome
         from prospecting_queue_items q
         left join crm_leads l on l.id = q.lead_id and l.organization_id = q.organization_id
         left join contacts c on c.id = q.contact_id and c.organization_id = q.organization_id
        where q.organization_id = $1 and q.contact_id = $2
          and q.origin = 'contato_indicado'
        order by q.created_at desc limit 1`,
      [organizationId, contactId],
    );
    const it = item.rows?.[0];
    if (it) {
      const empresaCustom = it.empresa_custom ?? {};
      const indicacao = it.indicacao ?? {};
      const indicadoPor = texto(indicacao.indicado_por_nome);
      const nomeIndicado = texto(indicacao.nome_indicado) ?? texto(it.contato_nome);
      const estadoContato = lerEstadoAngulo(it.contato_custom ?? {});
      const estado: EstadoDesfechoAngulo = {
        estado: 0,
        ...(indicadoPor ? { indicado_por: indicadoPor } : {}),
        ...(nomeIndicado ? { nome_indicado: nomeIndicado, dono_nome: nomeIndicado } : {}),
        ...(it.empresa_title ? { empresa_indicacao: it.empresa_title } : {}),
        ...(estadoContato ?? {}),
      };
      return {
        leadId: it.lead_id,
        custom: empresaCustom,
        fatos: {
          ...fatosDoBrief(empresaCustom, it.site_url),
          empresa: it.empresa_title,
        },
        estado,
        contatoIdEstado: contactId,
      };
    }
    if (!row) return null;
    return {
      leadId: row.id,
      custom,
      fatos: { ...fatosDoBrief(custom), empresa: row.title },
      estado: lerEstadoAngulo(custom),
    };
  } catch (err) {
    logger.warn("[angulo-sdr] contexto do lead não lido; turno segue sem o ângulo", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
    });
    return null;
  }
}

/** Merge na chave `angulo_sdr` sem tocar no resto do card. Nunca lança. */
export async function gravarEstadoAngulo(
  pool: Pick<pg.Pool, "query">,
  organizationId: string,
  leadId: string,
  patch: Partial<EstadoDesfechoAngulo>,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE public.crm_leads
          SET custom_fields = coalesce(custom_fields, '{}'::jsonb)
            || jsonb_build_object('angulo_sdr',
                 coalesce(custom_fields->'angulo_sdr', '{}'::jsonb) || $3::jsonb)
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, leadId, JSON.stringify(patch)],
    );
  } catch (err) {
    logger.warn("[angulo-sdr] estado não gravado (best-effort)", {
      organization_id: organizationId,
      lead_id: leadId,
      error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
    });
  }
}

/** Merge na chave `angulo_sdr` do CONTATO indicado. Nunca lança. */
export async function gravarEstadoAnguloContato(
  pool: Pick<pg.Pool, "query">,
  organizationId: string,
  contactId: string,
  patch: Partial<EstadoDesfechoAngulo>,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE public.contacts
          SET custom_fields = coalesce(custom_fields, '{}'::jsonb)
            || jsonb_build_object('angulo_sdr',
                 coalesce(custom_fields->'angulo_sdr', '{}'::jsonb) || $3::jsonb)
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, contactId, JSON.stringify(patch)],
    );
  } catch (err) {
    logger.warn("[angulo-sdr] estado do indicado não gravado (best-effort)", {
      organization_id: organizationId,
      contact_id: contactId,
      error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
    });
  }
}

/** Grava no destino certo do contexto (contato indicado ou card do lead). */
export async function gravarEstadoDoContexto(
  pool: Pick<pg.Pool, "query">,
  organizationId: string,
  contexto: ContextoAnguloLead,
  patch: Partial<EstadoDesfechoAngulo>,
): Promise<void> {
  if (contexto.contatoIdEstado)
    return gravarEstadoAnguloContato(pool, organizationId, contexto.contatoIdEstado, patch);
  return gravarEstadoAngulo(pool, organizationId, contexto.leadId, patch);
}

export type DesfechoInbound =
  | "recusa" | "encerramento" | "robo" | "robo_confirmacao" | "dono" | "ja_tem_site" | "preco" | "ocupado" | "atendente"
  | "atendente_que_trata"
  | "confirmou_sem_site" | "quer_ver" | "dono_quer_ver" | "dono_preco"
  | "nome_dono" | "reconheceu_dor" | "gostou" | "objecao_preco" | "valor_cliente"
  | "aceitou" | "quer_pensar" | "golpe" | "quer_mudar" | "indicado" | "humano"
  | "nome_estranhado" | "site_em_criacao" | "duvida"
  | "objecao_nao_precisa" | "objecao_nao_quero" | "objecao_resposta_vaga" | "objecao_repetida"
  | null;

/**
 * O inbound deste turno é robô? (vigia 16:27, Jump Espaço Funcional)
 * A automática respondeu, o recado saiu e o HUMANO perguntou "A respeito
 * do que seria?" + "Boa tarde!!!!!" segundos depois. A detecção genérica
 * (`ehRespostaDeRobo`) olhava a mensagem pinada do job (a automática) e
 * a janela da saudação automática, e o turno inteiro virou "robô":
 * validador barrou com `segundo_recado_robo`, a instrução mandou silêncio
 * e 2 turnos completaram com 0 envios — dúvida humana sem resposta.
 * Desfecho humano classificado (dúvida, dono, atendente, objeção…) ou
 * dúvida pendente no estado vencem a detecção genérica: humano que
 * entrou depois da automática é atendido, nunca silenciado como robô.
 */
export function inboundEhRoboAngulo(input: {
  desfecho: DesfechoInbound;
  mensagemDoJobEhRobo: boolean;
  estado?: EstadoDesfechoAngulo | null;
}): boolean {
  if (input.desfecho === "robo" || input.desfecho === "robo_confirmacao") return true;
  if (input.desfecho !== null) return false;
  if (input.estado?.duvida_em && !input.estado?.duvida_respondida_em) return false;
  return input.mensagemDoJobEhRobo;
}

/** Dúvida pendente: desfecho deste turno ou estado ainda sem resposta. */
export function duvidaPendenteAngulo(
  desfecho: DesfechoInbound,
  estado?: EstadoDesfechoAngulo | null,
): boolean {
  return desfecho === "duvida" || Boolean(estado?.duvida_em && !estado?.duvida_respondida_em);
}

const NAO_E_NOME = new Set([
  "sim", "não", "nao", "oi", "olá", "ola", "bom", "dia", "tarde", "noite",
  "pode", "falar", "fala", "comigo", "sou", "eu", "mesmo", "pois", "obrigado",
  "obrigada", "ok", "certo", "entendi", "manda", "quero", "ver", "preço", "preco",
  "diretor", "diretora", "gerente", "sócio", "socia", "sócia", "proprietário",
  "proprietária", "dono", "dona", "responsável", "atendente", "assistente",
  "consultora", "consultor", "vendedora", "vendedor", "recepcionista",
  "secretária", "secretaria", "funcionária", "funcionaria", "colaboradora",
]);

/** Nome que o dono disse ("meu nome é X", "sou o X", ou só "X" após a pergunta). */
export function extrairNomeDono(textoInbound: string): string | null {
  const t = textoInbound.trim().replace(/[.!]+$/, "");
  const declarado = t.match(/(?:meu nome [ée]|me chamo|quem fala [ée](?: o| a)?|aqui [ée](?: o| a)?|sou(?: o| a)?)\s+([A-ZÀ-Þ][\wÀ-ÿ]+(?:\s+[A-ZÀ-Þ][\wÀ-ÿ]+)?)/i);
  if (declarado?.[1]) {
    const brutas = declarado[1].split(/\s+/);
    if (brutas[0] && NAO_E_NOME.has(brutas[0].toLowerCase())) return null;
    const partes = brutas.filter((w) => !NAO_E_NOME.has(w.toLowerCase()));
    if (partes.length > 0 && partes[0] && !NAO_E_NOME.has(partes[0].toLowerCase()))
      return partes.join(" ");
  }
  if (/^[A-Za-zÀ-ÿ]+(?:\s+[A-Za-zÀ-ÿ]+){0,2}$/.test(t)) {
    const palavras = t.split(/\s+/);
    if (palavras.every((w) => !NAO_E_NOME.has(w.toLowerCase())))
      return palavras.map((w) => w[0]?.toUpperCase() + w.slice(1)).join(" ");
  }
  return null;
}

/** Valor que o cliente disse considerar justo ("consigo 800", "R$ 1.000"). */
export function extrairValorCliente(textoInbound: string): number | null {
  const comMoeda = textoInbound.match(/R\$\s*([\d.]+(?:,\d{2})?)/i);
  if (comMoeda?.[1]) return normalizarNumero(comMoeda[1]);
  const solto = textoInbound.match(/\b(?:consigo|pago|posso|justo|vale|por|até|ate)\s+(?:uns?\s+)?(\d[\d.]{2,})\b/i);
  if (solto?.[1]) return normalizarNumero(solto[1]);
  const soNumero = textoInbound.trim().match(/^(\d[\d.]{2,})$/);
  if (soNumero?.[1]) return normalizarNumero(soNumero[1]);
  return null;
}

/**
 * Objeção suave de palavras (dono, 16/dez 14:45): "não precisa" e "não
 * quero/não tenho interesse" uma vez se contornam; recusa seca é outra
 * régua (`ehRecusaSecaDoLead`). Guardas: quem pede preço/link, gostou ou
 * reclama de preço na mesma mensagem não está objetando seco — é avanço
 * ou objeção de preço, com desfecho próprio.
 */
function tipoObjecaoSuaveDePalavras(
  t: string,
): "nao_precisa" | "nao_quero" | null {
  if (
    /quanto custa|qual (?:o )?(?:valor|pre[çc]o)|quero ver|manda o link|pode mandar|gostei|muito caro|t[áa] caro|caro demais|sem dinheiro|sem cart[ãa]o|fora do (?:meu )?or[çc]amento/.test(t)
  )
    return null;
  if (
    /n[ãa]o (?:preciso|precisamos|precisa)(?: de (?:site|isso|nada))?\b|n[ãa]o (?:tenho|temos) necessidade|n[ãa]o [ée] necess[áa]rio/.test(t) &&
    !/n[ãa]o precisa (?:pagar|se preocupar|ter pressa)/.test(t)
  )
    return "nao_precisa";
  if (
    /n[ãa]o (?:quero|queremos|vou querer|vamos querer|tenho interesse|temos interesse|me interessa|nos interessa|estou interessad[oa]|estamos interessad[oa]s?)\b|\bsem interesse\b|\bdispenso\b/.test(t) &&
    !/n[ãa]o quero (?:pagar|perder|ficar sem|mudar)/.test(t)
  )
    return "nao_quero";
  return null;
}

/**
 * Resposta vaga/estranhamento depois da pesquisa (Luiz, elétrica,
 * 16/dez): dono dentro, pesquisa mostrada e ele responde "não achou?",
 * "a sua busca foi por onde?" ou "está tudo certo sim" — classificava
 * null, o brief não mandava contornar e a segura voltava para trás.
 * É objeção suave: responder curto e contornar (dor, comparar sem
 * custo, link real uma vez). Guardas: só com dono dentro + pesquisa
 * mostrada; avanço na mesma mensagem (quer ver, preço, gostou, caro)
 * não é vaga; recusa seca já parou antes.
 */
function ehRespostaVagaAposPesquisa(
  t: string,
  atual?: EstadoDesfechoAngulo | null,
): boolean {
  const donoDentro = Boolean(
    atual?.dono_confirmado_em || atual?.dono_nome || atual?.indicado_por,
  );
  if (!donoDentro || !atual?.pesquisa_mostrada_em) return false;
  if (
    /quanto custa|qual (?:o )?(?:valor|pre[çc]o)|quero ver|manda o link|pode mandar|gostei|muito caro|t[áa] caro|caro demais|sem dinheiro|sem cart[ãa]o/.test(t)
  )
    return false;
  return (
    /n[ãa]o achou|como (?:assim )?(?:n[ãa]o achou|n[ãa]o encontrou)|busca foi por onde|buscou (?:por )?onde|procurou (?:por )?onde|onde (?:voc[êe] )?(?:buscou|procurou|pesquisou)|pesquisou (?:por )?onde/.test(t) ||
    /^(?:est[áa]|t[áa]) tudo certo(?: sim)?[.!]?$|tudo certo (?:sim|por aqui|aqui)|j[áa] (?:est[áa]|t[áa]) (?:bom|bem|certo|[óo]timo) assim|(?:est[áa]|t[áa]) (?:bom|bem|certo) assim|assim (?:est[áa]|t[áa]) (?:bom|bem|certo)|deixa assim|n[ãa]o mexe/.test(t.trim())
  );
}

/**
 * Objeção suave depois do contorno já enviado é repetição (despedida e
 * silêncio, sem loop); antes do contorno é a primeira, que se contorna.
 */
function desfechoDaObjecaoSuave(
  tipo: NonNullable<EstadoDesfechoAngulo["objecao_tipo"]>,
  atual?: EstadoDesfechoAngulo | null,
): DesfechoInbound {
  if (atual?.objecao_contornada_em) return "objecao_repetida";
  switch (tipo) {
    case "nao_precisa":
      return "objecao_nao_precisa";
    case "nao_quero":
      return "objecao_nao_quero";
    case "ja_tem_site":
      return "ja_tem_site";
    case "site_em_criacao":
      return "site_em_criacao";
    case "resposta_vaga":
      return "objecao_resposta_vaga";
  }
}

/**
 * Classificação do inbound para gravar a etapa (guia, não porta). Conservadora
 * nas paradas (recusa seca/robô) e aberta no avanço: qualquer humano que não
 * recusa seco avança — objeção suave contorna, e quem pula etapa (quer ver,
 * preço, gostou, valor) é classificado na etapa dele.
 */
export function classificarInboundAngulo(
  textoInbound: string,
  atual?: EstadoDesfechoAngulo | null,
): DesfechoInbound {
  const t = textoInbound.toLowerCase();
  // Recusa SECA ("não me mande mais", "para de mandar"): parada única
  // desde a primeira vez. "Não precisa/não quero/não tenho interesse"
  // uma vez é objeção suave e contorna mais abaixo (dono, 16/dez 14:45).
  if (ehRecusaSecaDoLead(textoInbound)) return "recusa";
  // Confirmação automática de recado (vigia 12:27): também é robô, não
  // humano que respondeu depois do recado — silêncio, sem agradecer.
  if (ehConfirmacaoAutomaticaDeRecado(textoInbound)) return "robo_confirmacao";
  if (/digite \d|menu|op[çc][ãa]o \d|atendimento autom[áa]tico|mensagem autom[áa]tica|resposta autom[áa]tica|obrigado pelo contato!?\s*(?:digite|escolha)/.test(t)) return "robo";
  // Robô de horário (vigia 16/dez, Center Car): resposta automática de
  // horário de atendimento/funcionamento. Conservador para não pegar
  // humano falando do horário dele ("meu horário está apertado",
  // "que horário você prefere?", "nosso horário de almoço").
  if (/hor[áa]rio de (?:atendimento|funcionamento)|nosso hor[áa]rio\s*(?:de atendimento|de funcionamento|:|[ée]\b)|fora do (?:nosso )?hor[áa]rio|retornaremos/.test(t)) return "robo";
  // Nome da empresa estranhado/corrigido (vigia 13:27): aceitar na hora,
  // nunca insistir no nome do card. Conservador: correção explícita.
  if (/nome (?:errado|n[ãa]o [ée] esse)|n[ãa]o [ée] esse (?:o )?nome|empresa errada|ligou errado|chamou errado|n[ãa]o somos (?:a|o|essa|esse)\b|mudou (?:o|de) nome|agora (?:somos|se chama|[ée] a|[ée] o)\b|o nome (?:certo )?[ée]\s/.test(t) && !/aqui [ée] (?:o|a) (?:dono|dona|respons[áa]vel|diretor|gerente|s[óo]ci)/.test(t))
    return "nome_estranhado";
  // Quem pede recebe (dono, 29/dez — Amízia): pedido/autorização de
  // qualquer pessoa vence papel de atendente/secretária, objeção e
  // etapa. Recusa/opt-out e robô já pararam acima; nome estranhado
  // também (não mandar link da empresa errada). Feedback vem depois.
  const negouLink =
    /n[ãa]o (?:pode|quero|precisa|manda|mande|envia|envie|passa|passe)\b[^.!?\n]{0,20}(?:link|site|ver|mandar|enviar)|n[ãa]o quero ver/.test(t);
  const pediuLink =
    !negouLink &&
    /pode (?:me )?(?:enviar|mandar)(?: para mim| pra mim| aqui)?\b|pode (?:enviar|mandar) (?:o )?(?:link|site)\b|(?:envia|envie|manda|mande|passa|passe)(?: para mim| pra mim| aqui)\b|(?:me )?(?:envia|envie|manda|mande|passa|passe) (?:o )?(?:link|site)\b|quero ver|quero conhecer|deixa eu ver|me mostra|mostra a[ií]|cad[êe] o link|qual (?:[ée] )?(?:o )?link|eu encaminho|encaminho (?:ao|para o|pro) (?:setor|respons[áa]vel)|eu repasso|repasso (?:ao|para o|pro) (?:setor|respons[áa]vel)/.test(t);
  if (pediuLink) return "quer_ver";
  // Site em criação/quase pronto (vigia 13:27, Kevin) e já tem site:
  // objeção suave — contorna comparando sem custo, não encerra. Depois
  // do contorno enviado, repetir vira despedida (sem loop).
  if (/site[^.!?\n]{0,30}(?:sendo (?:criado|feito|montado)|em (?:cria[çc][ãa]o|constru[çc][ãa]o|desenvolvimento)|quase pronto|ficando pronto)|(?:est[áa]|t[áa]|estamos|estou) (?:sendo )?(?:criando|fazendo|montando) (?:o |um )?site|j[áa] contratei|ag[êe]ncia (?:est[áa]|t[áa]|estamos|estou) (?:fazendo|criando)|meu (?:sobrinho|filho|conhecido) (?:est[áa]|t[áa]|estamos|estou) (?:fazendo|criando)/.test(t))
    return desfechoDaObjecaoSuave("site_em_criacao", atual);
  if (/j[áa] (?:tenho|temos) site|temos site|meu site [ée]|nosso site (?:[ée]|j[áa] est[áa] no ar|est[áa] no ar)/.test(t))
    return desfechoDaObjecaoSuave("ja_tem_site", atual);
  if (/golpe|[ée] confi[áa]vel|como (?:sei|garante)|isso [ée] verdade|n[ãa]o confio/.test(t)) return "golpe";
  // Indicado: passou contato de quem decide (telefone ou "fala com o X").
  if (/(?:fala|fale|chama|procura) com (?:o|a) \w+|o (?:dono|respons[áa]vel) [ée] (?:o|a) \w+|(?:whats|telefone|n[úu]mero)(?: dele| dela)? [ée]?\s*[:\-]?\s*\(?\d{2}\)?\s*9?\d{4}/.test(t)) return "indicado";
  // Assistente/funcionário também é atendente (vigia 16/dez: "sou
  // assistente da dona" ouviu pitch como se fosse a dona).
  // Consultora/vendedora/recepcionista também é atendente (vigia 14:27,
  // Daiane: "sou a Daiane, consultora" virou dona pelo nome e ouviu nota +
  // sem site como se fosse a dona; repetiu o fato no recado).
  const ehAtendenteExplicito =
    /n[ãa]o sou (?:o|a) respons[áa]vel|sou (?:a|o) (?:secret[áa]ria|recepcionista|atendente|consultora?|vendedora?|colaboradora?)|(?:sou|aqui [ée]|quem fala [ée])(?: a| o)? (?:assistente|funcion[áa]ri[oa])\b|assistente (?:da|do|de)\b|(?:sou|aqui [ée]|quem fala [ée])[^.!?\n]{0,40}\b(?:consultora?|vendedora?|recepcionista|secret[áa]ria|atendente|assistente|funcion[áa]ri[oa]|colaboradora?)\b|sou da equipe\b/.test(t);
  // Atendente que se oferece para tratar (vigia 10:27: "Pode ser comigo
  // sobre o site." ouviu o pedido de chamar a responsável repetido).
  // Caminho válido SEM virar dono: pitch empurrado segue barrado, recado
  // curto permitido; se ela pedir o link, `quer_ver` acima já venceu.
  // "Pode falar comigo" sozinho continua dono (quem decide
  // responde assim à abertura); só vira atendente-que-trata com contexto
  // de atendente (ela se declarou, ou o recado já foi pedido a ela).
  const contextoAtendente =
    ehAtendenteExplicito ||
    Boolean(atual?.recado_atendente_em) ||
    Boolean(atual?.atendente_que_trata_em);
  const seOfereceParaTratar =
    /\bpode ser comigo\b|\bpode tratar comigo\b|\btrata comigo\b|\beu resolvo\b|\bpode deixar comigo\b|\beu cuido disso\b/.test(t) ||
    (contextoAtendente && /\bpode falar comigo\b|\bfala comigo\b/.test(t));
  if (seOfereceParaTratar && !atual?.dono_confirmado_em) return "atendente_que_trata";
  if (ehAtendenteExplicito) return "atendente";
  // Dúvida em vez do nome (vigia 14:27, Edison: "O que seria Franz?"):
  // responder curto primeiro, nunca repetir só a pergunta do nome.
  if (/o que seria|sobre o que (?:seria|[ée])|do que se trata|quem [ée] voc[êe]|o que voc[êe] quer|qual o motivo|como assim\?/.test(t) && !atual?.pesquisa_mostrada_em)
    return "duvida";
  // Objeção suave de palavras (dono, 16/dez 14:45), depois de atendente
  // declarada sem pedido de link e ANTES do
  // encerramento genérico: "não precisa, obrigado" contorna na primeira
  // vez; "agradecemos o contato" sozinho continua parada única.
  const objecaoPalavras = tipoObjecaoSuaveDePalavras(t);
  if (objecaoPalavras) return desfechoDaObjecaoSuave(objecaoPalavras, atual);
  // Resposta vaga/estranhamento com dono dentro e pesquisa mostrada
  // (Luiz, elétrica): mesmo contorno, antes do encerramento genérico —
  // "está tudo certo sim" não é parada, é objeção suave.
  if (ehRespostaVagaAposPesquisa(t, atual))
    return desfechoDaObjecaoSuave("resposta_vaga", atual);
  // Encerramento claro (vigia 11:27): parada única igual à recusa seca.
  // Menu automático que agradece e pede dígito já caiu em robô acima.
  if (ehEncerramentoDoLead(textoInbound)) return "encerramento";
  // Apresentação (vigia 09:27): nome dito ("sou o Carlos", "meu nome é
  // Carlos", "aqui é Carlos") ou cargo de quem decide (diretor/gerente/
  // sócio/proprietário) = dono dentro, mesmo sem a palavra "responsável"
  // e mesmo sem o nome ter sido perguntado.
  const nomeDeclarado = /(?:meu nome [ée]|me chamo|quem fala [ée](?: o| a)?|aqui [ée](?: o| a)?|sou(?: o| a)?)\s+[a-zà-ÿ]{2,}/.test(t)
    ? extrairNomeDono(textoInbound)
    : null;
  const ehCargoDecisor =
    !ehAtendenteExplicito &&
    /(?:sou|aqui [ée]|quem fala [ée])(?: o| a)? (?:diretor|diretora|gerente|s[óo]ci[oa]|propriet[áa]ri[oa]|dono|dona|respons[áa]vel)\b/.test(t);
  const ehDono =
    !ehAtendenteExplicito &&
    (/sou eu|eu mesmo|eu sou o (?:dono|respons[áa]vel|propriet[áa]rio)|(?<!n[ãa]o )sou o (?:dono|respons[áa]vel|propriet[áa]rio)|aqui [ée] o (?:dono|respons[áa]vel)|pode falar comigo|fala comigo/.test(t) ||
      ehCargoDecisor ||
      nomeDeclarado !== null);
  const confirmouSemSite =
    /n[ãa]o (?:tenho|temos|tem|possui|possu[íi]mos) (?:um )?site|sem site mesmo|realmente n[ãa]o (?:tenho|temos)|[ée] de prop[óo]sito|n[ãa]o tenho mesmo|isso mesmo,? n[ãa]o/.test(t);
  const querVer =
    !negouLink &&
    /pode (?:me )?(?:mandar|enviar)|quero ver|me mostra|deixa eu ver|quero conhecer|manda o link/.test(t);
  const pediuPreco = /quanto custa|qual (?:o )?valor|quanto (?:é|fica|sai)|pre[çc]o/.test(t);
  if (/quero mudar|mudar tudo|n[ãa]o gostei|troca(?:r)? (?:a cor|o logo|a foto|tudo)|muda(?:r)? (?:a cor|o logo|a foto|tudo)/.test(t)) return "quer_mudar";
  if (/vou pensar|preciso pensar|deixa eu pensar|penso e te falo|depois te falo/.test(t)) return "quer_pensar";
  if (atual?.objecao_preco_em || atual?.link_enviado_em) {
    const valor = extrairValorCliente(textoInbound);
    if (valor !== null && valor >= 100 && !pediuPreco) return "valor_cliente";
  }
  if (/muito caro|t[áa] caro|caro demais|sem dinheiro|sem cart[ãa]o|n[ãa]o tenho cart[ãa]o|fora do (?:meu )?or[çc]amento|n[ãa]o consigo pagar/.test(t)) return "objecao_preco";
  if (/fechado|pode fazer|quero fechar|vamos fechar|aceito|topo|pode come[çc]ar|quero esse/.test(t)) return "aceitou";
  if (/gostei|ficou (?:bom|lindo|[óo]timo|legal)|muito bom|adorei|curti/.test(t)) return "gostou";
  if (ehDono && (confirmouSemSite || querVer)) return "dono_quer_ver";
  if (ehDono && pediuPreco) return "dono_preco";
  if (confirmouSemSite) return "confirmou_sem_site";
  if (querVer) return "quer_ver";
  if (pediuPreco) return "preco";
  if (/agora n[ãa]o posso|estou ocupado|no meio do (?:servi[çc]o|atendimento)|depois eu (?:vejo|falo)/.test(t)) return "ocupado";
  // Nome do dono: declarado vale sempre (não só depois de perguntado);
  // nome solto só depois da pergunta. Nunca palavra de conversa.
  if (!atual?.dono_nome && nomeDeclarado) return "nome_dono";
  if (atual?.nome_perguntado_em && !atual?.dono_nome && extrairNomeDono(textoInbound)) return "nome_dono";
  if (ehDono) return "dono";
  // "Sim" logo depois da abertura que pergunta o responsável (ou da
  // abertura do indicado) é o dono confirmando — não humano genérico.
  if (
    (atual?.abertura_em || atual?.indicado_por) &&
    !atual?.dono_confirmado_em &&
    /^(sim|isso|isso mesmo|sou|sou eu|eu|pode falar|fala comigo)\b/.test(t.trim())
  )
    return "dono";
  if (/vou (?:repassar|passar|chamar)|ele n[ãa]o est[áa]|o respons[áa]vel n[ãa]o|quem fala [ée] a|atendente|n[ãa]o sou (?:o|a) respons[áa]vel|sou (?:a|o) (?:secret[áa]ria|recepcionista|atendente)/.test(t)) return "atendente";
  if (atual?.pesquisa_mostrada_em && !atual?.confirmou_sem_site_em &&
      /^(sim|isso|verdade|pois [ée]|faz sentido|[ée] verdade|realmente|exatamente|pior que [ée])\b/.test(t.trim()))
    return "confirmou_sem_site";
  // Sim depois do pedido de permissão = autorização do link. No B, a
  // etapa depois de confirmar sem site já é o pedido de permissão.
  if (
    (atual?.solucao_apresentada_em ||
      (atual?.variante_sdr === "B" && atual?.dor_mostrada_em)) &&
    !atual?.link_enviado_em &&
    /^(sim|pode|pode sim|manda|manda sim|quero|quero sim|claro|ok|beleza|pode mandar|pode mostrar|mostra|envia|manda a[íi])\b/.test(t.trim())
  )
    return "quer_ver";
  if (atual?.dor_mostrada_em && !atual?.solucao_apresentada_em &&
      /^(sim|isso|verdade|pois [ée]|faz sentido|[ée] verdade|realmente|exatamente|pior que [ée])\b/.test(t.trim()))
    return "reconheceu_dor";
  // Humano genérico (oi/bom dia/pois não): avança, nunca cai em null mudo.
  if (/^(oi|ol[áa]|bom dia|boa tarde|boa noite|pois n[ãa]o|sim|pode falar|fala|diga)\b/.test(t.trim())) return "humano";
  return null;
}

/** Nome certo da empresa dito na correção ("agora somos a X", "o nome é X"). */
export function extrairNomeCorretoEmpresa(textoInbound: string): string | null {
  const m = textoInbound.match(
    /(?:agora (?:somos|se chama|[ée] a|[ée] o)|o nome (?:certo )?[ée](?: a| o)?|n[ãa]o somos (?:a|o)|somos (?:a|o))\s+([A-ZÀ-Þ][\wÀ-ÿ]+(?:\s+(?:[A-ZÀ-Þ][\wÀ-ÿ]+|de|da|do|e)){0,4})/i,
  );
  const nome = m?.[1]?.trim().replace(/[.!?,]+$/, "");
  return nome && nome.length >= 3 ? nome : null;
}

/** Patch de etapa a partir do desfecho (null = nada a gravar). */
export function patchDoDesfecho(
  desfecho: DesfechoInbound,
  atual: EstadoDesfechoAngulo | null,
  agoraIso: string,
  textoInbound?: string,
): Partial<EstadoDesfechoAngulo> | null {
  const estado = atual?.estado ?? 0;
  const max = (n: EstadoAngulo) => Math.max(estado, n) as EstadoAngulo;
  switch (desfecho) {
    case "recusa":
      return atual?.recusou_em ? null : { estado: 4, recusou_em: agoraIso };
    case "encerramento":
      return atual?.encerrado_em ? null : { estado: 4, encerrado_em: agoraIso };
    case "robo_confirmacao":
      // O recado já foi deixado (foi ele que o robô confirmou): grava a
      // parada para nenhum turno/follow-up falar com o robô de novo.
      // Humano que falar depois continua avançando normalmente.
      return atual?.recado_robo_em ? null : { recado_robo_em: agoraIso };
    case "ja_tem_site":
      // Objeção suave: não é estado 4 nem parada — contorna comparando.
      return {
        estado: max(1),
        ja_tem_site_em: atual?.ja_tem_site_em ?? agoraIso,
        objecao_em: atual?.objecao_em ?? agoraIso,
        objecao_tipo: "ja_tem_site",
      };
    case "objecao_nao_precisa":
    case "objecao_nao_quero":
    case "objecao_resposta_vaga":
      return {
        estado: max(1),
        objecao_em: atual?.objecao_em ?? agoraIso,
        objecao_tipo:
          desfecho === "objecao_nao_precisa"
            ? "nao_precisa"
            : desfecho === "objecao_nao_quero"
              ? "nao_quero"
              : "resposta_vaga",
      };
    case "objecao_repetida":
      // Repetiu depois do contorno: despedida única e silêncio (mesma
      // parada da recusa), fora do follow-up — sem insistir em loop.
      return {
        estado: 4,
        objecao_repetida_em: atual?.objecao_repetida_em ?? agoraIso,
        recusou_em: atual?.recusou_em ?? agoraIso,
      };
    case "nome_estranhado": {
      const nome = textoInbound ? extrairNomeCorretoEmpresa(textoInbound) : null;
      return {
        nome_estranhado_em: atual?.nome_estranhado_em ?? agoraIso,
        ...(nome ? { nome_correto_empresa: nome } : {}),
      };
    }
    case "site_em_criacao":
      // Não vira estado 4 nem sai do follow-up: site ainda não está no ar.
      return {
        estado: max(1),
        site_em_criacao_em: atual?.site_em_criacao_em ?? agoraIso,
        objecao_em: atual?.objecao_em ?? agoraIso,
        objecao_tipo: "site_em_criacao",
      };
    case "dono": {
      const nome = textoInbound ? extrairNomeDono(textoInbound) : null;
      const nomeValido = nome && nome.split(/\s+/).length <= 2 ? nome : null;
      return {
        estado: max(1),
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        ...(atual?.duvida_em ? { duvida_respondida_em: agoraIso } : {}),
        ...(atual?.dono_nome || nomeValido
          ? nomeValido && !atual?.dono_nome
            ? { dono_nome: nomeValido }
            : {}
          : { nome_perguntado_em: atual?.nome_perguntado_em ?? agoraIso }),
      };
    }
    case "nome_dono": {
      const nome = textoInbound ? extrairNomeDono(textoInbound) : null;
      return {
        estado: max(1),
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        ...(atual?.duvida_em ? { duvida_respondida_em: agoraIso } : {}),
        ...(nome ? { dono_nome: nome } : {}),
      };
    }
    case "confirmou_sem_site":
      // Confirmou: próxima etapa é a dor (link só quando pedir para ver).
      return { estado: max(1), confirmou_sem_site_em: atual?.confirmou_sem_site_em ?? agoraIso };
    case "reconheceu_dor":
      return {
        estado: max(1),
        dor_confirmada_em: atual?.dor_confirmada_em ?? agoraIso,
      };
    case "dono_quer_ver":
      return {
        estado: max(2),
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        quer_ver_em: atual?.quer_ver_em ?? agoraIso,
      };
    case "quer_ver":
      return { estado: max(2), quer_ver_em: atual?.quer_ver_em ?? agoraIso };
    case "gostou":
      return { estado: max(3), gostou_em: atual?.gostou_em ?? agoraIso };
    case "objecao_preco":
      return { estado: max(3), objecao_preco_em: atual?.objecao_preco_em ?? agoraIso };
    case "valor_cliente": {
      const valor = textoInbound ? extrairValorCliente(textoInbound) : null;
      if (valor === null) return null;
      return valor >= 497
        ? { estado: max(3), valor_cliente: valor }
        : { estado: max(3), valor_cliente: valor, valor_abaixo_piso_em: agoraIso };
    }
    case "aceitou":
      return { estado: max(3), fechamento_em: atual?.fechamento_em ?? agoraIso };
    case "quer_mudar":
      return { estado: max(3), mudancas_pedidas_em: atual?.mudancas_pedidas_em ?? agoraIso };
    case "quer_pensar":
      return { quer_pensar_em: agoraIso };
    case "golpe":
      return { golpe_suspeita_em: agoraIso };
    case "dono_preco":
      return {
        estado: max(1),
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        ...(atual?.preco_pedido_em
          ? { preco_insistido_em: agoraIso }
          : { preco_pedido_em: agoraIso }),
      };
    case "preco":
      return atual?.preco_pedido_em
        ? { preco_insistido_em: agoraIso }
        : { preco_pedido_em: agoraIso };
    case "duvida":
      return { duvida_em: agoraIso, duvida_respondida_em: undefined };
    case "atendente_que_trata":
      // Só marca o caminho; `recado_atendente_em` grava depois do envio
      // aceito (turno inbound), igual ao recado da atendente comum.
      return atual?.atendente_que_trata_em
        ? null
        : { atendente_que_trata_em: agoraIso };
    case "ocupado":
      return { ocupado_hora: agoraIso };
    default:
      return null;
  }
}

/**
 * Rajada inteira (vigia 09:27): o drain coalesce a rajada no job da
 * primeira mensagem e só ela era classificada — "oi" + "sou o Carlos"
 * perdia a apresentação. Classifica cada mensagem em sequência, com o
 * estado já atualizado pela anterior, e devolve o desfecho final + patch
 * mesclado. Recusa em qualquer mensagem da rajada vence (parada única).
 */
export function classificarRajadaAngulo(
  textos: readonly string[],
  atual: EstadoDesfechoAngulo | null,
  agoraIso: string,
): { desfecho: DesfechoInbound; patch: Partial<EstadoDesfechoAngulo> | null } {
  let estadoAtual = atual;
  let desfechoFinal: DesfechoInbound = null;
  let patchFinal: Partial<EstadoDesfechoAngulo> | null = null;
  for (const texto of textos) {
    if (!texto.trim()) continue;
    const desfecho = classificarInboundAngulo(texto, estadoAtual);
    if (!desfecho) continue;
    const patch = patchDoDesfecho(desfecho, estadoAtual, agoraIso, texto);
    // Confirmação de robô não apaga humano que já falou na mesma rajada;
    // humano depois dela sobrescreve pelo caminho normal.
    if (
      desfechoFinal !== "recusa" &&
      desfechoFinal !== "encerramento" &&
      desfechoFinal !== "objecao_repetida" &&
      !(
        desfecho === "robo_confirmacao" &&
        desfechoFinal !== null &&
        desfechoFinal !== "robo" &&
        desfechoFinal !== "robo_confirmacao"
      )
    )
      desfechoFinal = desfecho;
    if (patch) {
      patchFinal = { ...(patchFinal ?? {}), ...patch };
      estadoAtual = { estado: 0, ...(estadoAtual ?? {}), ...patch };
    }
    if (
      desfecho === "recusa" ||
      desfecho === "encerramento" ||
      desfecho === "objecao_repetida"
    )
      desfechoFinal = desfecho;
  }
  return { desfecho: desfechoFinal, patch: patchFinal };
}
