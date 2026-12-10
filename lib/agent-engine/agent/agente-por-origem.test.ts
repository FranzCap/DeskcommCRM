import { describe, expect, it, vi } from 'vitest';

import type { LoadedRouter } from './router-config';
import {
  ETIQUETA_SITE_GERADO,
  membroDaOrigem,
  origemDoLeadDaConversa,
  PALAVRA_DA_ORIGEM_NO_ROTEADOR,
} from './agente-por-origem';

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
 * A leitura da origem (item da fila mais recente do contato, ou a etiqueta
 * de site gerado na ficha) e o casamento do membro do roteador pela palavra
 * da origem — sem id fixo de agente, e falhando aberto quando nada casa.
 */

function router(members: LoadedRouter['members']): LoadedRouter {
  return {
    id: 'router-1',
    name: 'R',
    classifierModel: null,
    classifierProvider: null,
    sticky: true,
    minConfidence: 0.6,
    fallbackAgentId: null,
    members,
  };
}

/** Os 4 membros do roteador-modelo, com os textos registrados ao vivo (AUDITORIA-PR8.md §3). */
const MEMBROS_MODELO: LoadedRouter['members'] = [
  { agentId: 'agent-sdr', intentName: 'venda_sites', intentDescription: 'Venda de Sites para Negócios Locais', examples: [] },
  { agentId: 'agent-saas', intentName: 'saas', intentDescription: 'Onboarding & Vendas FraLib SaaS', examples: [] },
  { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'Suporte Técnico & Ajuda Operacional', examples: [] },
  { agentId: 'agent-b2b', intentName: 'prospeccao_b2b', intentDescription: 'Prospeccao B2B & Parcerias Estrategicas', examples: [] },
];

/** Dublê de pool que responde por tabela — `query` decide pelo SQL, como os demais degraus. */
function fakePool(opcoes: {
  item?: { origin: string | null; campaign_id: string | null } | null;
  tags?: unknown;
  falha?: boolean;
}) {
  return {
    query: vi.fn(async (sql: string) => {
      if (opcoes.falha === true) throw new Error('banco fora do ar');
      if (sql.includes('prospecting_queue_items')) {
        return { rows: opcoes.item === undefined || opcoes.item === null ? [] : [opcoes.item] };
      }
      if (sql.includes('from contacts')) {
        return { rows: opcoes.tags === undefined ? [] : [{ tags: opcoes.tags }] };
      }
      throw new Error(`SQL de pool não previsto: ${sql}`);
    }),
  };
}

describe('origemDoLeadDaConversa: de onde sai a origem', () => {
  it('o item da fila mais recente do contato manda: origem + campanha', async () => {
    const db = fakePool({ item: { origin: 'hunter_b2b', campaign_id: 'camp-1' } });

    const out = await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1');

    expect(out).toEqual({ origin: 'hunter_b2b', campaignId: 'camp-1' });
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('prospecting_queue_items'), [
      'org-1',
      'contato-1',
    ]);
    // Com item, a ficha nem é lida.
    expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('from contacts'), expect.anything());
  });

  it('item de site sem campanha: a origem vale, a campanha é nula', async () => {
    const db = fakePool({ item: { origin: 'site_gerado', campaign_id: null } });

    expect(await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1')).toEqual({
      origin: 'site_gerado',
      campaignId: null,
    });
  });

  it('sem item, a etiqueta de site gerado na ficha vale como origem', async () => {
    const db = fakePool({ tags: ['cliente', ETIQUETA_SITE_GERADO] });

    expect(await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1')).toEqual({
      origin: 'site_gerado',
      campaignId: null,
    });
  });

  it('sem item e sem etiqueta: origem desconhecida, null — o turno segue como antes', async () => {
    const db = fakePool({ tags: ['cliente'] });

    expect(await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1')).toBeNull();
  });

  it('contato inexistente: null, sem erro', async () => {
    const db = fakePool({});

    expect(await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1')).toBeNull();
  });

  it('origem fora da lista (valor antigo, anterior à 9517) não vale — cai na etiqueta', async () => {
    const semTag = fakePool({ item: { origin: 'superadmin_pendente', campaign_id: null }, tags: [] });
    expect(await origemDoLeadDaConversa(semTag as never, 'org-1', 'contato-1')).toBeNull();

    const comTag = fakePool({
      item: { origin: 'superadmin_pendente', campaign_id: null },
      tags: [ETIQUETA_SITE_GERADO],
    });
    expect(await origemDoLeadDaConversa(comTag as never, 'org-1', 'contato-1')).toEqual({
      origin: 'site_gerado',
      campaignId: null,
    });
  });

  it('erro de banco vira null — nunca derruba o turno', async () => {
    const db = fakePool({ falha: true });

    expect(await origemDoLeadDaConversa(db as never, 'org-1', 'contato-1')).toBeNull();
  });
});

describe('membroDaOrigem: o membro do roteador pela palavra da origem', () => {
  it('hunter casa com o membro B2B pelo NOME da intenção', () => {
    const out = membroDaOrigem(router(MEMBROS_MODELO), 'hunter_b2b');
    expect(out?.agentId).toBe('agent-b2b');
    expect(out?.intentName).toBe('prospeccao_b2b');
  });

  it('site casa com o membro SDR pelo NOME da intenção', () => {
    expect(membroDaOrigem(router(MEMBROS_MODELO), 'site_gerado')?.agentId).toBe('agent-sdr');
  });

  it('o indicado usa o mesmo membro do site (o SDR do lead original)', () => {
    expect(membroDaOrigem(router(MEMBROS_MODELO), 'contato_indicado')?.agentId).toBe('agent-sdr');
  });

  it('sem nome que case, a DESCRIÇÃO do modelo clonado vale', () => {
    const semNomes = router(
      MEMBROS_MODELO.map((m) => ({ ...m, intentName: 'intencao_generica' })),
    );
    expect(membroDaOrigem(semNomes, 'hunter_b2b')?.agentId).toBe('agent-b2b');
    expect(membroDaOrigem(semNomes, 'site_gerado')?.agentId).toBe('agent-sdr');
  });

  it('o NOME vence a descrição: o primeiro por posição que só casa na descrição perde', () => {
    const membros: LoadedRouter['members'] = [
      { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'ajuda com o site', examples: [] },
      { agentId: 'agent-sdr', intentName: 'venda_sites', intentDescription: 'vendas', examples: [] },
    ];
    expect(membroDaOrigem(router(membros), 'site_gerado')?.agentId).toBe('agent-sdr');
  });

  it('acento não atrapalha o casamento', () => {
    const membros: LoadedRouter['members'] = [
      { agentId: 'agent-sdr', intentName: 'vendas', intentDescription: 'Venda de Sités para negócios', examples: [] },
    ];
    expect(membroDaOrigem(router(membros), 'site_gerado')?.agentId).toBe('agent-sdr');
  });

  it('nada casou: null — o turno segue pela régua do número, nunca para o agente errado', () => {
    const membros: LoadedRouter['members'] = [
      { agentId: 'agent-vendas', intentName: 'vendas', intentDescription: 'quer comprar', examples: [] },
      { agentId: 'agent-suporte', intentName: 'suporte', intentDescription: 'problema técnico', examples: [] },
    ];
    expect(membroDaOrigem(router(membros), 'hunter_b2b')).toBeNull();
    expect(membroDaOrigem(router(membros), 'site_gerado')).toBeNull();
  });

  it('a tabela de palavras é a documentada: b2b para hunter, site para site e indicado', () => {
    expect(PALAVRA_DA_ORIGEM_NO_ROTEADOR).toEqual({
      hunter_b2b: 'b2b',
      site_gerado: 'site',
      contato_indicado: 'site',
    });
  });
});
