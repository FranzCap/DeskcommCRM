import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { resolveTurnAgent } from './resolve-turn-agent';
import type { PublishedAgentConfig } from './agent-config';
import type { LoadedRouter } from './router-config';
import type { OrigemDoLead } from './agente-por-origem';

/**
 * O DEGRAU 0d — A ORIGEM DO LEAD (item #31).
 *
 * ─── O defeito ──────────────────────────────────────────────────────────────
 *
 * O degrau 0c só vale para a conversa que NASCEU de um item da fila. O lead
 * que escreveu primeiro — a abordagem ainda não saiu, o item foi cancelado,
 * ou o lead nem tem item — cai no roteador, que classifica a INTENÇÃO da
 * mensagem, não a origem: um lead hunter perguntando preço classifica como
 * SaaS e troca de agente no meio da conversa.
 *
 * ─── O que este arquivo mede ────────────────────────────────────────────────
 *
 * A conversa do lead de origem conhecida é atendida pelo agente DA ORIGEM —
 * em todo turno dela — e o classificador nem roda. Os lados opostos são a
 * maior parte dos casos, porque cada um é uma forma de a mudança virar
 * sequestro de conversa: lead sem origem, agente sem versão publicada, e a
 * precedência dos degraus acima (campanha, campanha de entrada, fila).
 */

/** Config mínima válida — `agentId`/`versionId` são a identidade que importa. */
function fakeConfig(agentId: string, versionId = `v-${agentId}`): PublishedAgentConfig {
  return {
    agentId,
    versionId,
    agentName: agentId,
    systemPrompt: 'prompt',
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    credentialId: null,
    maxSteps: 5,
    historyMessageWindow: 20,
    historyTokenWindow: 4000,
    handoffKeywords: [],
    handoffToolEnabled: false,
    proposalAiDraftEnabled: true,
    splitMessages: false,
    splitMaxChars: 900,
    inboundDebounceMs: null,
    replyMinIntervalMs: null,
    multimodalInput: false,
    casesEnabled: false,
    toolIds: [],
    knowledgeSourceIds: [],
    skillNames: null,
    activeKbVersionId: null,
    ragTopK: 5,
    ragSimilarityThreshold: 0.72,
    janelaDeAtendimento: null,
    versionCreatedBy: null,
    operatorEnabled: false,
    operatorModel: null,
    operatorToolIds: [],
    pipelineIds: [],
    agentCreatedBy: null,
    vozEnabled: false,
    vozQuando: 'espelhar',
  };
}

/** Os 4 membros do roteador-modelo, com os textos registrados ao vivo (AUDITORIA-PR8.md §3). */
function router(overrides: Partial<LoadedRouter> = {}): LoadedRouter {
  return {
    id: 'router-1',
    name: 'R',
    classifierModel: 'claude-haiku-4-5',
    classifierProvider: null,
    sticky: true,
    minConfidence: 0.6,
    fallbackAgentId: null,
    members: [
      { agentId: 'agent-sdr', intentName: 'venda_sites', intentDescription: 'Venda de Sites para Negócios Locais', examples: [] },
      { agentId: 'agent-saas', intentName: 'saas', intentDescription: 'Onboarding & Vendas FraLib SaaS', examples: [] },
      { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'Suporte Técnico & Ajuda Operacional', examples: [] },
      { agentId: 'agent-b2b', intentName: 'prospeccao_b2b', intentDescription: 'Prospeccao B2B & Parcerias Estrategicas', examples: [] },
    ],
    ...overrides,
  };
}

const baseInput = {
  tenantId: 'org-1',
  leadId: 'lead-1',
  jobId: 'job-1',
  channelSessionId: 'sess-1',
  conversationId: 'conv-1',
  stickyAgentId: null,
  stickyIntent: null,
};

/**
 * Deps com os quatro degraus de origem INJETADOS. Os de campanha e o da
 * fila devolvem `null` por padrão (a conversa não nasceu de nenhum deles);
 * o da origem também, salvo o caso que diz o contrário.
 */
function deps(opcoes: {
  daSaida?: string | null;
  daEntrada?: string | null;
  daFila?: string | null;
  origem?: OrigemDoLead | null;
  agenteDaCampanha?: string | null;
  /** O veredito do classificador dublê — default `{ intentName: 'saas', confidence: 0.9 }`. */
  classificacao?: { intentName: string | null; confidence: number };
  porId?: (id: string) => PublishedAgentConfig | null;
  router?: LoadedRouter | null;
  doNumero?: PublishedAgentConfig | null;
}) {
  const loadPublishedAgentConfigById = vi.fn(async (_db, _org, id: string) =>
    (opcoes.porId ?? ((i: string) => fakeConfig(i)))(id),
  );
  const loadPublishedAgentConfig = vi.fn(async () => opcoes.doNumero ?? fakeConfig('agent-do-numero'));
  const agenteDaCampanha = vi.fn(async () => opcoes.daSaida ?? null);
  const agenteDaCampanhaDeEntrada = vi.fn(async () => opcoes.daEntrada ?? null);
  const agenteDaFila = vi.fn(async () => opcoes.daFila ?? null);
  const origemDoLead = vi.fn(async () => opcoes.origem ?? null);
  const lerAgenteDaCampanha = vi.fn(async () => opcoes.agenteDaCampanha ?? null);
  const classifyIntent = vi.fn(async () => opcoes.classificacao ?? { intentName: 'saas', confidence: 0.9 });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    loadPublishedAgentConfigById,
    loadPublishedAgentConfig,
    agenteDaCampanha,
    agenteDaCampanhaDeEntrada,
    agenteDaFila,
    origemDoLead,
    lerAgenteDaCampanha,
    classifyIntent,
    log,
    deps: {
      log,
      loadActiveRouter: vi.fn(async () => ('router' in opcoes ? opcoes.router : null)),
      loadPublishedAgentConfigById,
      loadPublishedAgentConfig,
      agenteDaCampanha,
      agenteDaCampanhaDeEntrada,
      agenteDaFila,
      origemDoLead,
      lerAgenteDaCampanha,
      classifyIntent,
      consultarJev: vi.fn(() => ({
        estado: Promise.resolve('desligada'),
        escolha: Promise.resolve(null),
        observar: vi.fn(),
      })),
      temIaDeSempre: vi.fn(async () => true),
    } as never,
  };
}

describe('degrau 0d: quem responde o lead é o agente da origem dele', () => {
  it('GREEN: o lead hunter que perguntou preço responde pelo B2B, com a versão publicada dele', async () => {
    const d = deps({
      origem: { origin: 'hunter_b2b', campaignId: null },
      router: router(),
      porId: (id) => (id === 'agent-b2b' ? fakeConfig('agent-b2b', 'versao-publicada-b2b') : null),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('origem');
    expect(out.config?.agentId).toBe('agent-b2b');
    expect(out.config?.versionId).toBe('versao-publicada-b2b');
    // O membro B2B decide: o roteador e a intenção dele ficam na resolução.
    expect(out.routerId).toBe('router-1');
    expect(out.intentName).toBe('prospeccao_b2b');
    // O agente do número não é consultado: o degrau está ACIMA dele.
    expect(d.loadPublishedAgentConfig).not.toHaveBeenCalled();
    // Sem classificação: a origem decide sozinha.
    expect(d.classifyIntent).not.toHaveBeenCalled();
    expect(d.log.info).toHaveBeenCalledWith(
      expect.stringContaining('origem do lead'),
      expect.objectContaining({
        origem: 'hunter_b2b',
        agentId: 'agent-b2b',
        agentVersionId: 'versao-publicada-b2b',
      }),
    );
  });

  it('o lead de site responde pelo SDR da CAMPANHA do item — o roteador nem é consultado', async () => {
    const d = deps({
      origem: { origin: 'site_gerado', campaignId: 'camp-1' },
      agenteDaCampanha: 'agent-sdr-da-campanha',
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'oi, vi meu site' }, d.deps);

    expect(out.outcome).toBe('origem');
    expect(out.config?.agentId).toBe('agent-sdr-da-campanha');
    expect(out.routerId).toBeNull();
    expect(out.intentName).toBeNull();
    expect(d.classifyIntent).not.toHaveBeenCalled();
    expect(d.lerAgenteDaCampanha).toHaveBeenCalledWith(expect.anything(), 'org-1', 'camp-1');
  });

  it('site com campanha sem agente cai no membro SDR do roteador', async () => {
    const d = deps({
      origem: { origin: 'site_gerado', campaignId: 'camp-1' },
      agenteDaCampanha: null,
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'oi, vi meu site' }, d.deps);

    expect(out.outcome).toBe('origem');
    expect(out.config?.agentId).toBe('agent-sdr');
    expect(out.intentName).toBe('venda_sites');
    expect(d.classifyIntent).not.toHaveBeenCalled();
  });

  it('lead de site só com a etiqueta (sem item, sem campanha) responde pelo SDR do roteador', async () => {
    const d = deps({
      origem: { origin: 'site_gerado', campaignId: null },
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'oi' }, d.deps);

    expect(out.outcome).toBe('origem');
    expect(out.config?.agentId).toBe('agent-sdr');
    expect(d.lerAgenteDaCampanha).not.toHaveBeenCalled();
  });

  it('(a) lead SEM origem continua como hoje: o classificador decide (e o hunter viraria SaaS)', async () => {
    const d = deps({ origem: null, router: router(), porId: (id) => fakeConfig(id) });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('classified');
    expect(out.config?.agentId).toBe('agent-saas');
    expect(d.classifyIntent).toHaveBeenCalled();
  });

  it('(b) origem conhecida mas SEM membro no roteador: segue pela régua do número, sem sequestro', async () => {
    const semB2b = router({
      members: [
        { agentId: 'agent-vendas', intentName: 'vendas', intentDescription: 'quer comprar', examples: [] },
        { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'problema técnico', examples: [] },
      ],
    });
    const d = deps({
      origem: { origin: 'hunter_b2b', campaignId: null },
      router: semB2b,
      classificacao: { intentName: 'vendas', confidence: 0.9 },
      doNumero: fakeConfig('agent-do-numero'),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    // O degrau não achou membro B2B e NÃO inventou agente: o classificador decidiu.
    expect(out.outcome).toBe('classified');
    expect(out.config?.agentId).toBe('agent-vendas');
    expect(d.classifyIntent).toHaveBeenCalled();
  });

  it('(c) agente da origem ARQUIVADO/sem versão publicada cai no agente do número, com aviso e sem erro', async () => {
    const d = deps({
      origem: { origin: 'hunter_b2b', campaignId: null },
      router: router(),
      porId: () => null,
      doNumero: fakeConfig('agent-do-numero'),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    // Com roteador presente, a queda é 'no_match' com o agente do número — o
    // degrau não segura a conversa sem agente publicado.
    expect(out.outcome).toBe('no_match');
    expect(out.config?.agentId).toBe('agent-do-numero');
    expect(d.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('origem sem versão publicada'),
      expect.objectContaining({ conversationId: 'conv-1' }),
    );
  });

  it('(d) a FILA vence a origem: conversa que nasceu do item responde por quem abordou', async () => {
    const d = deps({
      daFila: 'agent-b2b-da-fila',
      origem: { origin: 'hunter_b2b', campaignId: null },
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('fila_b2b');
    expect(out.config?.agentId).toBe('agent-b2b-da-fila');
    expect(d.origemDoLead).not.toHaveBeenCalled();
  });

  it('(e) a CAMPANHA vence a origem: conversa que nasceu de campanha responde pelo agente dela', async () => {
    const d = deps({
      daSaida: 'agent-da-campanha-classica',
      origem: { origin: 'hunter_b2b', campaignId: null },
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('campanha');
    expect(out.config?.agentId).toBe('agent-da-campanha-classica');
    expect(d.origemDoLead).not.toHaveBeenCalled();
  });

  it('sabotagem: o degrau existe no código, abaixo da fila e acima do roteador', () => {
    const fonte = readFileSync(path.join(process.cwd(), 'lib/agent-engine/agent/resolve-turn-agent.ts'), 'utf8');
    expect(fonte).toContain("outcome: 'origem'");
    expect(fonte).toContain('origemDoLeadDaConversa');
    expect(fonte).toContain('membroDaOrigem');
    // O degrau 0d vem depois do `outcome: 'fila_b2b'` e antes do
    // `if (roteadorDoNumero === null)` — é o que o coloca abaixo da fila e
    // acima da classificação.
    expect(fonte.indexOf("outcome: 'origem'")).toBeGreaterThan(fonte.indexOf("outcome: 'fila_b2b'"));
    expect(fonte.indexOf("outcome: 'origem'")).toBeLessThan(fonte.indexOf('if (roteadorDoNumero === null)'));
  });
});
