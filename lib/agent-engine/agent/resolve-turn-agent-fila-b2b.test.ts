import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { resolveTurnAgent } from './resolve-turn-agent';
import type { PublishedAgentConfig } from './agent-config';
import type { LoadedRouter } from './router-config';

/**
 * O DEGRAU 0c — A FILA B2B, QUEM ABORDOU ATENDE A RESPOSTA (rewire, 03/dez/2026).
 *
 * ─── O defeito ──────────────────────────────────────────────────────────────
 *
 * A fila aborda gente que nunca falou com a empresa, e a conversa nasce da
 * abordagem — não de campanha clássica nem de frase de anúncio. Sem degrau
 * próprio, a resposta cai no roteador, que classifica a INTENÇÃO da resposta
 * — não a origem: um lead hunter perguntando preço classifica como SaaS e
 * troca de agente; um lead de site cai no SDR mesmo quando o classificador
 * não casa nada (o agente publicado da sessão com maior prioridade).
 *
 * ─── O que este arquivo mede ────────────────────────────────────────────────
 *
 * A resposta volta para o agente do item da fila que criou a conversa — em
 * todo turno dela — e o classificador nem roda. Os lados opostos são a maior
 * parte dos casos, porque cada um é uma forma de a mudança virar sequestro
 * de conversa: conversa que não nasceu da fila, agente sem versão publicada.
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
      { agentId: 'agent-vendas', intentName: 'vendas', intentDescription: 'quer comprar', examples: [] },
      { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'problema técnico', examples: [] },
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
 * Deps com os três degraus de origem INJETADOS. Os de campanha devolvem
 * `null` por padrão (a conversa não nasceu de campanha); o da fila também,
 * salvo o caso que diz o contrário.
 */
function deps(opcoes: {
  daSaida?: string | null;
  daEntrada?: string | null;
  daFila?: string | null;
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
  const classifyIntent = vi.fn(async () => ({ intentName: 'vendas', confidence: 0.9 }));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    loadPublishedAgentConfigById,
    loadPublishedAgentConfig,
    agenteDaCampanha,
    agenteDaCampanhaDeEntrada,
    agenteDaFila,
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

describe('degrau 0c: quem responde a abordagem da fila é o agente que abordou', () => {
  it('GREEN: o lead hunter que perguntou preço responde pelo B2B, com a versão publicada dele', async () => {
    const d = deps({
      daFila: 'b2b00000-0000-4000-a000-000000000001',
      porId: (id) =>
        id === 'b2b00000-0000-4000-a000-000000000001'
          ? fakeConfig('b2b00000-0000-4000-a000-000000000001', 'versao-publicada-b2b')
          : null,
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('fila_b2b');
    expect(out.config?.agentId).toBe('b2b00000-0000-4000-a000-000000000001');
    expect(out.config?.versionId).toBe('versao-publicada-b2b');
    expect(d.loadPublishedAgentConfigById).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'b2b00000-0000-4000-a000-000000000001',
    );
    // O agente do número não é consultado: o degrau está ACIMA dele.
    expect(d.loadPublishedAgentConfig).not.toHaveBeenCalled();
    // Sem roteador, sem classificação: a fila decide sozinha.
    expect(d.classifyIntent).not.toHaveBeenCalled();
    expect(d.log.info).toHaveBeenCalledWith(
      expect.stringContaining('fila B2B'),
      expect.objectContaining({
        agentId: 'b2b00000-0000-4000-a000-000000000001',
        agentVersionId: 'versao-publicada-b2b',
      }),
    );
  });

  it('o degrau vence o ROTEADOR do número: o classificador nem roda', async () => {
    const d = deps({
      daFila: 'b2b00000-0000-4000-a000-000000000001',
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('fila_b2b');
    expect(out.config?.agentId).toBe('b2b00000-0000-4000-a000-000000000001');
    expect(out.routerId).toBeNull();
    expect(d.classifyIntent).not.toHaveBeenCalled();
  });

  it('(a) conversa que NÃO nasceu da fila continua como hoje: agente do número', async () => {
    const d = deps({ daFila: null, router: null, doNumero: fakeConfig('agent-do-numero') });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'oi, tudo bem?' }, d.deps);

    expect(out.outcome).toBe('no_router');
    expect(out.config?.agentId).toBe('agent-do-numero');
  });

  it('(b) agente da fila ARQUIVADO/sem versão publicada cai no agente do número, com aviso e sem erro', async () => {
    const d = deps({
      daFila: 'agente-arquivado',
      router: null,
      porId: () => null,
      doNumero: fakeConfig('agent-do-numero'),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('no_router');
    expect(out.config?.agentId).toBe('agent-do-numero');
    expect(d.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('fila sem versão publicada'),
      expect.objectContaining({ conversationId: 'conv-1' }),
    );
  });

  it('sabotagem: o degrau existe no código e está acima do roteador', () => {
    const fonte = readFileSync(path.join(process.cwd(), 'lib/agent-engine/agent/resolve-turn-agent.ts'), 'utf8');
    expect(fonte).toContain("outcome: 'fila_b2b'");
    expect(fonte).toContain('agenteDaFilaDaConversa');
    // O degrau 0c vem antes do `if (roteadorDoNumero === null)` — é o que o
    // coloca acima do roteador.
    expect(fonte.indexOf('fila_b2b')).toBeLessThan(fonte.indexOf('if (roteadorDoNumero === null)'));
  });
});
