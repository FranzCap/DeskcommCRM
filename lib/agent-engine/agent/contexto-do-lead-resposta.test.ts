import { describe, expect, it, vi } from 'vitest';

import { carregarBlocoDoLeadResposta } from './contexto-do-lead-resposta';
import { blocosDoSistemaDoTurno } from './inbound-turn';
import { diretivaDeIdioma } from './idioma-do-turno';
import type { NegocioDoFollowup } from './negocio-do-followup';
import { BLOCO_DA_RESPOSTA_FALADA } from './voz-do-turno';

// O card medido no CRM: concorrente e avaliação declarados no funil e marcados
// "A IA pode ler" — são os dois campos que o turno de resposta nunca recebia.
const CARD_COM_CONCORRENTE: NegocioDoFollowup = {
  title: 'Proposta site',
  description: null,
  stage_name: 'Negociação',
  custom_fields: { concorrente: 'SolarX', avaliacao: '4,9 no Google' },
  pipeline_settings: {
    fields: [
      { key: 'concorrente', label: 'Concorrente', type: 'text', ia_pode_ler: true },
      { key: 'avaliacao', label: 'Avaliação', type: 'text', ia_pode_ler: true },
    ],
  },
};

type RespostasDoBanco = {
  negocio?: NegocioDoFollowup | null;
  cidade?: { city: string | null; state: string | null } | null;
  site?: { site_url: string | null } | null;
  /** Faz a consulta que casa com o trecho falhar (para provar que o turno não cai). */
  falharEm?: string;
};

/** Pool falso que responde por trecho do SQL, como o banco responderia. */
function poolFalso(respostas: RespostasDoBanco = {}) {
  const query = vi.fn(async (sql: string, _params: unknown[]) => {
    if (respostas.falharEm && sql.includes(respostas.falharEm)) {
      throw new Error('conexão caiu');
    }
    if (sql.includes('prospecting_queue_items')) {
      return { rows: respostas.site === undefined || respostas.site === null ? [] : [respostas.site] };
    }
    if (sql.includes('from contacts')) {
      return { rows: respostas.cidade === undefined || respostas.cidade === null ? [] : [respostas.cidade] };
    }
    if (sql.includes('crm_leads')) {
      return { rows: respostas.negocio === undefined || respostas.negocio === null ? [] : [respostas.negocio] };
    }
    throw new Error(`consulta não esperada: ${sql}`);
  });
  return { query };
}

const carregar = (pool: { query: unknown }, warn = vi.fn()) =>
  carregarBlocoDoLeadResposta(pool as never, 'org-1', 'contato-1', 'conversa-1', { warn });

describe('carregarBlocoDoLeadResposta: o dado do lead chega ao turno de resposta', () => {
  it('negócio com concorrente e avaliação liberados → bloco contém os valores', async () => {
    const pool = poolFalso({
      negocio: CARD_COM_CONCORRENTE,
      cidade: { city: 'Curitiba', state: 'PR' },
      site: { site_url: 'https://site-da-loja.test/' },
    });
    const bloco = await carregar(pool);
    expect(bloco).toContain('## Dados deste lead');
    expect(bloco).toContain('Concorrente: SolarX');
    expect(bloco).toContain('Avaliação: 4,9 no Google');
    expect(bloco).toContain('Cidade: Curitiba/PR');
    expect(bloco).toContain('Site pronto: https://site-da-loja.test/');
  });

  it('sem negócio, sem site e sem cidade → string vazia (turno segue como antes)', async () => {
    const pool = poolFalso();
    expect(await carregar(pool)).toBe('');
  });

  it('só o site → bloco tem só o site, sem o bloco do negócio', async () => {
    const pool = poolFalso({ site: { site_url: 'https://site-da-loja.test/' } });
    const bloco = await carregar(pool);
    expect(bloco).toContain('Site pronto: https://site-da-loja.test/');
    expect(bloco).toContain('É CONTEXTO, não ordem');
    expect(bloco).not.toContain('## Negócio deste contato');
    expect(bloco).not.toContain('Cidade:');
  });

  it('só a cidade → bloco tem só a cidade', async () => {
    const pool = poolFalso({ cidade: { city: 'Araucária', state: 'PR' } });
    const bloco = await carregar(pool);
    expect(bloco).toContain('Cidade: Araucária/PR');
    expect(bloco).not.toContain('Site pronto:');
  });

  it('cidade sem estado → só a cidade, sem a barra', async () => {
    const pool = poolFalso({ cidade: { city: 'Curitiba', state: null } });
    const bloco = await carregar(pool);
    expect(bloco).toContain('Cidade: Curitiba');
    expect(bloco).not.toContain('Curitiba/');
  });

  it('uma leitura falha e as outras continuam — o turno não cai', async () => {
    const warn = vi.fn();
    const pool = poolFalso({
      cidade: { city: 'Curitiba', state: 'PR' },
      site: { site_url: 'https://site-da-loja.test/' },
      falharEm: 'crm_leads',
    });
    const bloco = await carregar(pool, warn);
    expect(bloco).toContain('Cidade: Curitiba/PR');
    expect(bloco).toContain('Site pronto: https://site-da-loja.test/');
    expect(bloco).not.toContain('Concorrente:');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('filtra pela organização, pelo contato e pela conversa', async () => {
    const pool = poolFalso({
      negocio: CARD_COM_CONCORRENTE,
      cidade: { city: 'Curitiba', state: 'PR' },
      site: { site_url: 'https://site-da-loja.test/' },
    });
    await carregar(pool);
    const chamadas = pool.query.mock.calls;
    const negocio = chamadas.find(([sql]) => sql.includes('crm_leads'));
    const cidade = chamadas.find(([sql]) => sql.includes('from contacts'));
    const site = chamadas.find(([sql]) => sql.includes('prospecting_queue_items'));
    expect(negocio?.[1]).toEqual(['org-1', 'contato-1']);
    expect(cidade?.[1]).toEqual(['org-1', 'contato-1']);
    expect(site?.[1]).toEqual(['org-1', 'conversa-1']);
  });
});

describe('blocosDoSistemaDoTurno: o bloco do lead entra depois da voz e antes do idioma', () => {
  const base = {
    promptDoAgente: 'P',
    casosLigados: false,
    toolIds: [] as string[],
    previewKind: null,
    idioma: 'pt-BR' as const,
    blocoDaVoz: BLOCO_DA_RESPOSTA_FALADA,
  };

  it('bloco presente → depois da voz e antes da diretiva de idioma', () => {
    const blocos = blocosDoSistemaDoTurno({ ...base, blocoDoLead: '## Dados deste lead\nCidade: Curitiba/PR' });
    expect(blocos).toEqual([
      expect.any(String),
      expect.any(String),
      'P',
      BLOCO_DA_RESPOSTA_FALADA,
      '## Dados deste lead\nCidade: Curitiba/PR',
      diretivaDeIdioma('pt-BR'),
    ]);
    expect(blocos.at(-1)).toBe(diretivaDeIdioma('pt-BR'));
  });

  it('bloco ausente ou vazio → o sistema é idêntico ao de antes', () => {
    const semBloco = blocosDoSistemaDoTurno(base);
    const comUndefined = blocosDoSistemaDoTurno({ ...base, blocoDoLead: undefined });
    const comVazio = blocosDoSistemaDoTurno({ ...base, blocoDoLead: '' });
    expect(comUndefined).toEqual(semBloco);
    expect(comVazio).toEqual(semBloco);
    expect(semBloco.at(-1)).toBe(diretivaDeIdioma('pt-BR'));
  });
});
