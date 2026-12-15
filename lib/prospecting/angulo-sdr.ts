/**
 * ÂNGULO HÍBRIDO DO SDR (aprovado pelo dono em 14/dez/2026): abertura pedindo
 * o responsável com curiosidade, recado com fato para robô/atendente e
 * explicação completa só com o dono dentro. Este módulo é a parte de CÓDIGO
 * do pacote (peças 6, 7 e 8): brief de dados reais igual na abertura e no
 * turno de resposta, nome do agente do tenant, concorrente só conferido,
 * validador por estado com reescrita única e estado por desfecho por lead.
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
import { DADOS_REAIS_DO_LEAD } from "@/lib/agent-engine/agent/negocio-do-followup";

export type EstadoAngulo = 0 | 1 | 2 | 3 | 4;

export interface EstadoDesfechoAngulo {
  estado: EstadoAngulo;
  dono_nome?: string;
  dono_confirmado_em?: string;
  recado_robo_em?: string;
  recado_atendente_em?: string;
  ja_tem_site_em?: string;
  preco_pedido_em?: string;
  preco_insistido_em?: string;
  ocupado_hora?: string;
  recusou_em?: string;
  despedida_enviada_em?: string;
  dor_mostrada_em?: string;
  link_enviado_em?: string;
  followups?: string[];
  fato_usado?: string;
  /** Motivos do validador já registrados (medição, nunca texto do lead). */
  validacao?: { em: string; codigos: string[]; desfecho: "reescreveu" | "barrou" }[];
}

export interface FatosDoBrief {
  nota: string | null;
  avaliacoes: string | null;
  /** Só quando conferido de verdade; senão null e o campo some do brief. */
  concorrenteConferido: string | null;
  /** Nome gravado sem conferência: fora do brief, dentro do validador. */
  concorrenteNaoConferido: string | null;
  siteUrl: string | null;
  temSite: boolean | null;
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
    siteUrl: texto(c.site_url) ?? siteUrlFallback ?? null,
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

/** Bloco do ângulo para o brief (abertura e turno): nome, estado e a regra do link. */
export function blocoDoAngulo(input: {
  nomeAgente: string | null;
  estado: EstadoDesfechoAngulo | null;
  fatos: FatosDoBrief;
}): string {
  const linhas = ["[ÂNGULO DO DONO — ESTADO DA CONVERSA]"];
  if (input.nomeAgente)
    linhas.push(
      `Nome do agente (configurado pelo tenant): ${input.nomeAgente}. Apresente-se só com esse nome, sem "da FraLib" depois, nunca outro nome.`,
    );
  const e = input.estado;
  linhas.push(`Estado atual: ${e?.estado ?? 0} (0 pedir o responsável · 1 dono entrou/dor · 2 site+link · 3 venda · 4 encerramento). Não pule estado.`);
  if (e?.dono_nome) linhas.push(`Responsável: ${e.dono_nome} (nome que ele/atendente disse).`);
  if (e?.recado_robo_em) linhas.push("Recado ao robô/menu já deixado: silêncio até um humano responder.");
  if (e?.recusou_em) linhas.push("O lead RECUSOU: parada única, nenhuma mensagem nova nesta abordagem.");
  if (e?.ja_tem_site_em) linhas.push("Já confirmou que tem site: encerrado com respeito, fora do follow-up.");
  if (e?.preco_insistido_em) linhas.push("Ele insistiu no preço: responda o valor direto, sem enrolar.");
  else if (e?.preco_pedido_em) linhas.push("Ele pediu preço uma vez: âncora + link; se insistir, preço direto.");
  if (e?.followups?.length) linhas.push(`Follow-ups já enviados: ${e.followups.join(", ")}. Fato já usado não repete.`);
  if (!input.fatos.concorrenteConferido)
    linhas.push("Sem concorrente conferido no brief: nunca cite nome de concorrente; diga só \"concorrente aqui da região\".");
  // Diretiva do estado JÁ atualizado com a resposta atual do lead (quem monta
  // o bloco classifica o inbound antes): sem isto o modelo lia "Estado 0"
  // no turno em que o dono disse "sou eu mesmo" e repetia o pedido do
  // responsável em vez de fazer a dúvida do Estado 1.
  const estado = e?.estado ?? 0;
  const link = input.fatos.siteUrl;
  if (e?.preco_insistido_em && link && !e?.link_enviado_em)
    linhas.push(
      `Ele insistiu no preço: responda direto, link ANTES do preço, em bolhas separadas — primeiro "criei um site para vocês verem sem custo, já no ar: ${link}", depois o oficial R$ 1.497 em até 12x sem juros, sem entrada. Sem âncora.`,
    );
  else if (e?.preco_pedido_em && !e?.link_enviado_em && link)
    linhas.push(
      `Ele pediu preço: âncora curta (mercado R$ 2.000 a R$ 2.500) e o link na bolha seguinte — "olha o que eu já criei para vocês, sem custo para ver: ${link}" — e pergunte o que achou. Preço da escala só se ele insistir.`,
    );
  else if (estado === 1 && !e?.dor_mostrada_em)
    linhas.push(
      "O responsável JÁ entrou nesta conversa: NÃO peça o responsável de novo. Faça a dúvida do Estado 1 em 3 bolhas curtas (prazer + seu nome; perfil forte com o fato real, mas não achei o site; \"vocês não têm site mesmo, ou eu que não achei?\") e ESPERE. Sem link e sem preço neste turno, e não diga que criou site ainda.",
    );
  else if (estado === 1 && e?.dor_mostrada_em && !e?.dono_confirmado_em)
    linhas.push(
      "Ele já confirmou que não tem site (ou pediu para ver), mas ainda não confirmou ser o responsável: confirme isso numa bolha curta. Confirmando, o próximo passo é o link — nunca repita a pergunta já respondida.",
    );
  else if (estado === 1 && e?.dor_mostrada_em && e?.dono_confirmado_em)
    linhas.push(
      "A dúvida do Estado 1 já foi feita ao dono: não repita a dúvida nem peça o responsável. Responda ao que ele disse; confirmando que não tem site ou pedindo para ver, o link sai na resposta seguinte do Estado 2.",
    );
  else if (estado >= 2 && link && !e?.link_enviado_em)
    linhas.push(
      `O dono confirmou que não tem site ou pediu para ver: mande o link NESTA resposta, em bolha própria — potencial, concorrente só se conferido, "criei um site para vocês verem sem custo, já no ar: ${link}", risco zero (só paga depois de aprovado, domínio próprio e hospedagem de 1 ano) e pergunte o que achou. Sem preço junto do link.`,
    );
  else if (e?.link_enviado_em)
    linhas.push(
      "O link já foi enviado: não repita o link. Preço só depois que ele olhar ou pedir, um degrau por vez, começando pelo oficial R$ 1.497 em até 12x sem juros, sem entrada, primeira parcela só depois de aprovado com domínio próprio e hospedagem de 1 ano.",
    );
  linhas.push(
    "Link do site só depois da dor (Estado 2), no preço pedido/insistido ou no follow-up de quem já viu a dor/D+7 — e só o link deste lead. Bolha curta separada por linha em branco, uma pergunta por vez, sem promessa de topo do Google.",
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
  /** Esta mensagem é a despedida única pós-recusa. */
  despedida?: boolean;
  recadoRoboDeixado?: boolean;
  /**
   * Recado para robô/atendente repassar ao responsável (híbrido, seção 6):
   * "criei um para ele ver sem custo" passa SEM link junto quando o link
   * daquele lead existe no brief. O link continua só para o dono.
   */
  recadoParaResponsavel?: boolean;
  humanoRespondeuDepoisDoRecado?: boolean;
  /** O link deste lead já saiu em mensagem anterior (preço pode vir sem link junto). */
  linkJaEnviado?: boolean;
}

export interface MotivoValidacao {
  codigo: string;
  mensagem: string;
}

const ESCALA_SITE = [1497, 1197, 997, 497];
const VALORES_PERMITIDOS = new Set([
  ...ESCALA_SITE, 2000, 2500, 99.75, 83.08, 41.41, 250, 49.9,
]);

function normalizarNumero(s: string): number {
  return Number(s.replace(/\./g, "").replace(",", "."));
}

function bolhas(textoMsg: string): string[] {
  return textoMsg.split(/\n\s*\n|\n/).map((b) => b.trim()).filter(Boolean);
}

const SAUDACAO = /^(bom dia|boa tarde|boa noite|ol[áa]|oi)(?=[\s!?,.:]|$)/i;

/** Frases de um parágrafo, sem partir número (R$ 1.497, nota 4,7) nem URL. */
function frasesDe(paragrafo: string): string[] {
  const protegido = paragrafo
    // Link sem ponto final colava na frase seguinte (".../exemplo/ Você só
    // paga..."): a fronteira depois da URL é fim de frase.
    .replace(/(https?:\/\/\S+)\s+(?=[A-ZÀ-Þ])/g, "$1. ")
    .replace(/https?:\/\/\S+/gi, (u) => {
      const fim = u.endsWith(".") ? "." : "";
      return (fim ? u.slice(0, -1) : u).replace(/\./g, "\u0001") + fim;
    })
    .replace(/(\d)\.(\d)/g, "$1\u0001$2");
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
  const saida: string[] = [];
  for (const paragrafo of bolhas(textoMsg)) {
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
          if (pedaco !== "" && pedaco.length + 1 + palavra.length > 220) {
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

export function validarMensagemAngulo(
  textoMsg: string,
  ctx: ContextoValidacao,
): { ok: boolean; motivos: MotivoValidacao[] } {
  const motivos: MotivoValidacao[] = [];
  const add = (codigo: string, mensagem: string) => motivos.push({ codigo, mensagem });
  const t = textoMsg.trim();
  if (t === "") return { ok: false, motivos: [{ codigo: "vazio", mensagem: "Mensagem vazia." }] };
  const bs = bolhas(t);

  // 1. Bolha curta: ~220 caracteres, máx. 2 frases, máx. 1 pergunta por bolha.
  for (const b of bs) {
    if (b.length > 220) add("bolha_longa", `Bolha com ${b.length} caracteres (máx. ~220): encurte, uma ideia por bolha.`);
    // Ponto entre dígitos é milhar (R$ 2.000), não fim de frase.
    const semUrl = b.replace(/https?:\/\/\S+/gi, "").replace(/(\d)\.(\d)/g, "$1$2");
    const frases = semUrl.split(/[.!?]+/).filter((f) => f.trim() !== "").length;
    // Despedida, recado e a bolha de saudação do híbrido ("Boa tarde, tudo
    // bem? Sou o X. Gostaria de falar com o responsável.") têm 3 frases
    // curtas numa bolha por desenho aprovado.
    if (frases > 2 && !ctx.despedida && !ctx.recadoParaResponsavel && !SAUDACAO.test(b))
      add("bolha_muitas_frases", "Bolha com mais de 2 frases: separe em bolhas curtas.");
    if ((b.match(/\?/g) ?? []).length > 1) add("duas_perguntas", "Mais de uma pergunta na mesma bolha: uma pergunta por vez.");
  }
  if (ctx.despedida && bs.length > 1)
    add("despedida_longa", "Despedida pós-recusa é uma bolha só.");

  // 7/8. Recusa = parada única; robô = um recado e silêncio.
  if (ctx.recusou && !ctx.despedida)
    add("apos_recusa", "O lead recusou: nenhuma mensagem nova nesta abordagem.");
  if (ctx.recadoRoboDeixado && !ctx.humanoRespondeuDepoisDoRecado)
    add("segundo_recado_robo", "Recado ao robô/menu já foi deixado: silêncio até um humano responder.");

  // 2. Link só após a dor / preço insistido / follow-up certo, e só o do lead.
  const urls = t.match(/https?:\/\/\S+/gi) ?? [];
  const linkLiberado =
    ctx.permiteLink === true ||
    ctx.estado >= 2 ||
    ctx.precoPedido === true ||
    ctx.precoInsistido === true ||
    (ctx.followup === "d7") ||
    (ctx.followup != null && ctx.dorJaMostrada === true);
  for (const url of urls) {
    const limpa = url.replace(/[).,;]+$/, "");
    if (!linkLiberado)
      add("link_fora_de_estado", "Link antes da dor confirmada: tire o link desta mensagem.");
    else if (!ctx.fatos.siteUrl || limpa !== ctx.fatos.siteUrl.replace(/[).,;]+$/, ""))
      add("link_de_outro_lead", "Só o link do site deste lead pode sair; qualquer outra URL é proibida.");
  }

  // 3. Site criado só com link daquele lead (junto quando já é Estado 2+).
  const afirmaSite =
    /\b(criei|montei|preparei|fiz)\b[^.!?\n]{0,40}\b(site|pr[ée]via)\b/i.test(t) ||
    (ctx.recadoParaResponsavel === true &&
      /\b(criei|montei|preparei)\s+um\b[^.!?\n]{0,40}\bpara ele ver\b/i.test(t));
  if (afirmaSite && !ctx.fatos.siteUrl)
    add("site_sem_link", "Não afirme que criou site: não há link deste lead no brief.");
  else if (afirmaSite && !ctx.recadoParaResponsavel && urls.length === 0 && !ctx.linkJaEnviado) {
    // Era o defeito de 14/15/dez: "criei o site" saía sem link porque a
    // regra só valia no Estado 2 — estado que nenhum desfecho alcançava.
    // Agora vale sempre, e o motivo ensina a reescrita certa por estado.
    const perguntaDeFollowup = ctx.followup != null && /\?\s*$/.test(t);
    if (linkLiberado && ctx.fatos.siteUrl)
      add(
        "site_sem_link_junto",
        `Ao dizer que criou o site, mande o link junto, em bolha própria: ${ctx.fatos.siteUrl}`,
      );
    else if (!perguntaDeFollowup && ctx.estado === 0 && ctx.followup == null)
      add(
        "site_na_abertura",
        "Na abertura não cite site criado: peça o responsável com o fato real e a dúvida. O site e o link vão só para o dono.",
      );
    else if (!perguntaDeFollowup && ctx.estado === 1)
      add(
        "site_sem_link_junto",
        "Não diga que criou o site sem mandar o link: neste estado faça a dúvida (perfil forte, não achei o site, é de propósito?) e espere ele confirmar que não tem site ou pedir para ver.",
      );
  }

  // 4. Sem promessa de topo.
  if (/primeiro lugar|topo do google|topo das buscas|garant\w+[^.!?\n]{0,30}(google|topo|primeiro|ranking)|ranking[^.!?\n]{0,20}garant/i.test(t))
    add("promessa_de_topo", "Nunca prometa topo/primeiro lugar no Google; fale em ganhar autoridade com o tempo.");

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
    add("concorrente_nao_conferido", "Concorrente citado não está conferido: use \"concorrente aqui da região\", sem nome.");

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
    if (!VALORES_PERMITIDOS.has(v))
      add("preco_fora_da_escala", `Valor R$ ${v} fora da escala do site (1.497/1.197/997/497): corrija.`);
  }
  if (/\b(97|197)\b[^.!?\n]{0,30}(12x|parcel)/i.test(t) || /12x[^.!?\n]{0,30}\b(97|197)\b/i.test(t))
    add("plano_parcelado", "Preço de plano é por mês, nunca parcelado; parcelamento é só do site.");
  if ((valores.includes(250) || valores.includes(49.9)) && !ctx.degrau4Permitido)
    add("degrau4_fora_de_hora", "R$ 250 + R$ 49,90/mês é só última cartada no follow-up com objeção de preço e falta de cartão/dinheiro.");
  if (valores.length > 0 && ctx.estado === 0 && !ctx.precoPedido && !ctx.precoInsistido && ctx.followup == null)
    add("preco_na_abertura", "Preço não entra na primeira mensagem: peça o responsável com curiosidade.");
  if (daEscala.length > 0 && ctx.estado < 2 && !ctx.precoInsistido && ctx.followup == null)
    add(
      "preco_antes_do_link",
      ctx.fatos.siteUrl
        ? `Preço da escala só depois do link ou se ele insistir: agora é âncora curta + link em bolha própria (${ctx.fatos.siteUrl}) e perguntar o que achou.`
        : "Preço da escala só depois do link visto ou se ele insistir no preço; antes, âncora + link.",
    );
  // Link antes do preço também quando o preço pode sair: sem link já
  // enviado, a bolha do link vem ANTES da bolha do preço na mesma resposta.
  if (daEscala.length > 0 && !ctx.linkJaEnviado && ctx.followup == null) {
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
    linkLiberado
  )
    add(
      "preco_antes_do_link",
      `Depois da âncora vai o link, em bolha própria: ${ctx.fatos.siteUrl} — e pergunte o que achou.`,
    );

  // 10. Estado 0 sem pergunta de qualificação.
  if (ctx.estado === 0 && /de onde (?:v[êe]m|vem) (?:os )?clientes|como (?:voc[êe]s )?captam|quem cuida (?:disso|dessa parte)/i.test(t))
    add("qualificacao_estado0", "Na abertura não faça pergunta de qualificação: peça o responsável com curiosidade.");

  return { ok: motivos.length === 0, motivos };
}

// ─── Estado por desfecho: leitura/escrita e classificação do inbound ───────

export interface ContextoAnguloLead {
  leadId: string;
  custom: Record<string, unknown>;
  fatos: FatosDoBrief;
  estado: EstadoDesfechoAngulo | null;
}

/** Lead mais recente do contato (mesma regra do bloco do negócio). Nunca lança. */
export async function carregarContextoAnguloPorContato(
  pool: Pick<pg.Pool, "query">,
  organizationId: string,
  contactId: string,
): Promise<ContextoAnguloLead | null> {
  try {
    const { rows } = await pool.query<{ id: string; custom_fields: Record<string, unknown> | null }>(
      `select id, custom_fields from crm_leads
        where organization_id = $1 and contact_id = $2
        order by updated_at desc limit 1`,
      [organizationId, contactId],
    );
    const row = rows?.[0];
    if (!row) return null;
    const custom = row.custom_fields ?? {};
    return { leadId: row.id, custom, fatos: fatosDoBrief(custom), estado: lerEstadoAngulo(custom) };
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

export type DesfechoInbound =
  | "recusa" | "robo" | "dono" | "ja_tem_site" | "preco" | "ocupado" | "atendente"
  | "confirmou_sem_site" | "quer_ver" | "dono_quer_ver" | "dono_preco" | null;

/**
 * Classificação conservadora do inbound para gravar o estado (nunca adivinha
 * venda). Os desfechos `confirmou_sem_site`/`quer_ver` são a porta do
 * Estado 2: sem eles nenhum caminho chegava ao link (link pela IA = 0 em
 * 14 e 15/dez) — "não tenho site" e "pode mandar" caíam em `null` e a
 * conversa parava na dúvida.
 */
export function classificarInboundAngulo(textoInbound: string): DesfechoInbound {
  const t = textoInbound.toLowerCase();
  if (/n[ãa]o tenho interesse|n[ãa]o quero|para de (?:mandar|enviar)|n[ãa]o me (?:mande|chame)|remova meu|descadastr/.test(t)) return "recusa";
  if (/digite \d|menu|op[çc][ãa]o \d|atendimento autom[áa]tico|mensagem autom[áa]tica|resposta autom[áa]tica|obrigado pelo contato!?\s*(?:digite|escolha)/.test(t)) return "robo";
  const ehDono =
    /sou eu|eu mesmo|eu sou o (?:dono|respons[áa]vel|propriet[áa]rio)|sou o (?:dono|respons[áa]vel|propriet[áa]rio)|aqui [ée] o (?:dono|respons[áa]vel)|pode falar comigo|fala comigo/.test(t);
  const confirmouSemSite =
    /n[ãa]o (?:tenho|temos|tem|possui|possu[íi]mos) (?:um )?site|sem site mesmo|realmente n[ãa]o (?:tenho|temos)|[ée] de prop[óo]sito/.test(t);
  const querVer =
    /pode mandar|quero ver|manda a[íi]|me mostra|mostra a[íi]|pode enviar|deixa eu ver|quero conhecer/.test(t);
  const pediuPreco = /quanto custa|qual (?:o )?valor|quanto (?:é|fica|sai)|pre[çc]o/.test(t);
  if (ehDono && (confirmouSemSite || querVer)) return "dono_quer_ver";
  if (ehDono && pediuPreco) return "dono_preco";
  if (/j[áa] (?:tenho|temos) site|temos site|meu site [ée]|nosso site/.test(t)) return "ja_tem_site";
  if (confirmouSemSite) return "confirmou_sem_site";
  if (querVer) return "quer_ver";
  if (pediuPreco) return "preco";
  if (/agora n[ãa]o posso|estou ocupado|no meio do (?:servi[çc]o|atendimento)|depois eu (?:vejo|falo)/.test(t)) return "ocupado";
  if (ehDono) return "dono";
  if (/vou (?:repassar|passar|chamar)|ele n[ãa]o est[áa]|o respons[áa]vel n[ãa]o|quem fala [ée] a|atendente/.test(t)) return "atendente";
  return null;
}

/** Patch de estado a partir do desfecho do inbound (null = nada a gravar). */
export function patchDoDesfecho(
  desfecho: DesfechoInbound,
  atual: EstadoDesfechoAngulo | null,
  agoraIso: string,
): Partial<EstadoDesfechoAngulo> | null {
  const estado = atual?.estado ?? 0;
  switch (desfecho) {
    case "recusa":
      return atual?.recusou_em ? null : { estado: 4, recusou_em: agoraIso };
    case "ja_tem_site":
      return { estado: 4, ja_tem_site_em: agoraIso };
    case "dono":
      // Dor confirmada antes ("não tenho site", sem dono confirmado) + dono
      // confirmando agora = Estado 2: o link sai nesta resposta. Se o dono
      // já estava confirmado, `dor_mostrada_em` é só a dúvida enviada e
      // repetir "sou eu" não pula a confirmação de que não tem site.
      return {
        estado: (atual?.dor_mostrada_em && !atual?.dono_confirmado_em
          ? Math.max(estado, 2)
          : Math.max(estado, 1)) as EstadoAngulo,
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
      };
    case "dono_quer_ver":
      return {
        estado: Math.max(estado, 2) as EstadoAngulo,
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        dor_mostrada_em: atual?.dor_mostrada_em ?? agoraIso,
      };
    case "confirmou_sem_site":
    case "quer_ver":
      // Com o dono já dentro, confirmação/pedido libera o link (Estado 2).
      // Sem dono confirmado, registra a dor e avança para a dúvida — link
      // continua só para o dono, nunca para atendente/robô.
      return estado >= 1 && atual?.dono_confirmado_em
        ? {
            estado: Math.max(estado, 2) as EstadoAngulo,
            dor_mostrada_em: atual?.dor_mostrada_em ?? agoraIso,
          }
        : {
            estado: Math.max(estado, 1) as EstadoAngulo,
            dor_mostrada_em: atual?.dor_mostrada_em ?? agoraIso,
          };
    case "dono_preco":
      return {
        estado: Math.max(estado, 1) as EstadoAngulo,
        dono_confirmado_em: atual?.dono_confirmado_em ?? agoraIso,
        ...(atual?.preco_pedido_em
          ? { preco_insistido_em: agoraIso }
          : { preco_pedido_em: agoraIso }),
      };
    case "preco":
      return atual?.preco_pedido_em
        ? { preco_insistido_em: agoraIso }
        : { preco_pedido_em: agoraIso };
    case "ocupado":
      return { ocupado_hora: agoraIso };
    default:
      return null;
  }
}
