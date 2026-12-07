import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { resolveTurnAgent } from './resolve-turn-agent';
import type { PublishedAgentConfig } from './agent-config';
import type { LoadedRouter } from './router-config';
import {
  AGENTE_SUPORTE_FRALIB_ID,
  ORG_92_ID,
  SESSAO_92_ID,
} from './usuario-fralib';

/**
 * O DEGRAU -1 — O USUÁRIO DA FRALIB NO 92 ATENDE O SUPORTE, ACIMA DA ORIGEM
 * (regra do 92, decisões (b)/(c), 06/dez/2026).
 *
 * ─── O defeito ──────────────────────────────────────────────────────────────
 *
 * A regra do dono é keyed em QUEM a pessoa é ("vê se o número está no banco
 * de usuários"), mas o código decidia pelo TEXTO da mensagem (classificação
 * de intenção) — e, sem match, o usuário caía no SDR (vendas). Um usuário
 * pagante com o site fora do ar recebia um pitch em vez de ajuda.
 *
 * ─── O que este arquivo mede ────────────────────────────────────────────────
 *
 * O contato que é usuário da FraLib e escreve no 92 é atendido pelo agente
 * de suporte que já existe — em todo turno com inbound — mesmo quando a
 * conversa nasceu da fila ou da campanha. Os lados opostos são a maior parte
 * dos casos, porque cada um é uma forma de a mudança virar sequestro de
 * conversa: quem não é usuário, quem escreve noutro número, a passagem
 * explícita, o follow-up sem mensagem, o suporte sem versão publicada.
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

/** O turno no 92, com inbound — o caso em que a regra vale. */
const baseInput92 = {
  tenantId: ORG_92_ID,
  leadId: 'lead-1',
  jobId: 'job-1',
  channelSessionId: SESSAO_92_ID,
  conversationId: 'conv-1',
  stickyAgentId: null,
  stickyIntent: null,
};

/**
 * Deps com os degraus de origem E o de usuário INJETADOS. Campanha e fila
 * devolvem `null` por padrão (a conversa não nasceu de nenhuma); o de
 * usuário também, salvo o caso que diz o contrário.
 */
function deps(opcoes: {
  daSaida?: string | null;
  daEntrada?: string | null;
  daFila?: string | null;
  usuario?: number | null;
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
  const usuarioFralib = vi.fn(async () => opcoes.usuario ?? null);
  const classifyIntent = vi.fn(async () => ({ intentName: 'vendas', confidence: 0.9 }));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    loadPublishedAgentConfigById,
    loadPublishedAgentConfig,
    agenteDaCampanha,
    agenteDaCampanhaDeEntrada,
    agenteDaFila,
    usuarioFralib,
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
      usuarioFralib,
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

describe('degrau -1: o usuário da FraLib no 92 atende o suporte, acima da origem', () => {
  it('GREEN: o usuário que responde a abordagem da fila atende o suporte, não o SDR', async () => {
    const d = deps({
      daFila: '22222222-2222-4222-2222-222222222222',
      usuario: 82,
      porId: (id) => (id === AGENTE_SUPORTE_FRALIB_ID ? fakeConfig(id, 'versao-publicada-suporte') : null),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: 'meu site caiu' }, d.deps);

    expect(out.outcome).toBe('usuario_fralib');
    expect(out.config?.agentId).toBe(AGENTE_SUPORTE_FRALIB_ID);
    expect(out.config?.versionId).toBe('versao-publicada-suporte');
    expect(d.loadPublishedAgentConfigById).toHaveBeenCalledWith(
      expect.anything(),
      ORG_92_ID,
      AGENTE_SUPORTE_FRALIB_ID,
    );
    // O agente do número não é consultado: o degrau está ACIMA dele.
    expect(d.loadPublishedAgentConfig).not.toHaveBeenCalled();
    // Sem roteador, sem classificação: a identidade decide sozinha.
    expect(d.classifyIntent).not.toHaveBeenCalled();
    expect(d.log.info).toHaveBeenCalledWith(
      expect.stringContaining('usuário da FraLib'),
      expect.objectContaining({
        agentId: AGENTE_SUPORTE_FRALIB_ID,
        agentVersionId: 'versao-publicada-suporte',
        tenantFralib: 82,
      }),
    );
  });

  it('o degrau vence o ROTEADOR do número: o classificador nem roda', async () => {
    const d = deps({
      usuario: 89,
      router: router(),
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: 'quanto custa o PRO?' }, d.deps);

    expect(out.outcome).toBe('usuario_fralib');
    expect(out.config?.agentId).toBe(AGENTE_SUPORTE_FRALIB_ID);
    expect(out.routerId).toBeNull();
    expect(d.classifyIntent).not.toHaveBeenCalled();
  });

  it('o degrau vence a CAMPANHA que criou a conversa', async () => {
    const d = deps({
      daSaida: '22222222-2222-4222-2222-222222222222',
      usuario: 90,
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: 'oi' }, d.deps);

    expect(out.outcome).toBe('usuario_fralib');
    expect(d.agenteDaCampanha).not.toHaveBeenCalled();
    expect(d.agenteDaFila).not.toHaveBeenCalled();
  });

  it('(a) quem NÃO é usuário no 92 continua como hoje: a fila vence', async () => {
    const d = deps({
      daFila: '22222222-2222-4222-2222-222222222222',
      usuario: null,
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: 'quanto custa?' }, d.deps);

    expect(out.outcome).toBe('fila_b2b');
    expect(out.config?.agentId).toBe('22222222-2222-4222-2222-222222222222');
  });

  it('(b) usuário noutro número não passa pelo degrau: a fila vence', async () => {
    const d = deps({
      daFila: '22222222-2222-4222-2222-222222222222',
      usuario: 82,
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent(
      {} as never,
      {} as never,
      { ...baseInput92, tenantId: 'org-outra', channelSessionId: 'sess-outra', signal: 'meu site caiu' },
      d.deps,
    );

    expect(out.outcome).toBe('fila_b2b');
    expect(d.usuarioFralib).not.toHaveBeenCalled();
  });

  it('(c) a passagem EXPLÍCITA vence a identidade: quem foi passado não volta sozinho', async () => {
    const d = deps({
      daFila: '22222222-2222-4222-2222-222222222222',
      usuario: 82,
      porId: (id) => fakeConfig(id),
    });

    const out = await resolveTurnAgent(
      {} as never,
      {} as never,
      { ...baseInput92, signal: 'meu site caiu', passagemExplicita: true },
      d.deps,
    );

    expect(out.outcome).toBe('fila_b2b');
    expect(d.usuarioFralib).not.toHaveBeenCalled();
  });

  it('(d) follow-up sem mensagem não passa pelo degrau: mantém o agente da conversa', async () => {
    const d = deps({
      usuario: 82,
      router: null,
      doNumero: fakeConfig('agent-do-numero'),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: null }, d.deps);

    expect(out.outcome).toBe('no_router');
    expect(out.config?.agentId).toBe('agent-do-numero');
    expect(d.usuarioFralib).not.toHaveBeenCalled();
  });

  it('(e) suporte sem versão publicada cai na fila, com aviso e sem erro', async () => {
    const d = deps({
      daFila: '22222222-2222-4222-2222-222222222222',
      usuario: 82,
      porId: (id) => (id === AGENTE_SUPORTE_FRALIB_ID ? null : fakeConfig(id)),
    });

    const out = await resolveTurnAgent({} as never, {} as never, { ...baseInput92, signal: 'meu site caiu' }, d.deps);

    expect(out.outcome).toBe('fila_b2b');
    expect(out.config?.agentId).toBe('22222222-2222-4222-2222-222222222222');
    expect(d.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('sem versão publicada do suporte'),
      expect.objectContaining({ conversationId: 'conv-1', tenantFralib: 82 }),
    );
  });

  it('sabotagem: o degrau existe no código e está acima da campanha', () => {
    const fonte = readFileSync(path.join(process.cwd(), 'lib/agent-engine/agent/resolve-turn-agent.ts'), 'utf8');
    expect(fonte).toContain("outcome: 'usuario_fralib'");
    expect(fonte).toContain('ehUsuarioFralib');
    // O degrau -1 vem antes do `Degrau 0:` — é o que o coloca acima da origem.
    expect(fonte.indexOf('usuario_fralib')).toBeLessThan(fonte.indexOf('─── Degrau 0:'));
  });
});
