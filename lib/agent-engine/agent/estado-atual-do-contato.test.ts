/**
 * Estado atual do contato no turno de resposta.
 *
 * O defeito (28/12/2026): o guia/oferta enfileirado carregava o estado real
 * no payload, mas o turno de RESPOSTA só tinha o histórico. A pessoa já
 * tinha WhatsApp conectado, 5 sites prontos e o primeiro envio feito;
 * escreveu "testei sim, só que não deu" e o agente respondeu que o próximo
 * passo era "gerar o 1º site" — estado velho do histórico.
 *
 * Aqui fica pinçado: o estado gravado no contato entra no bloco do turno
 * com a ordem de vencer o histórico; sem estado gravado, silêncio (nunca
 * estado inventado); leitura que falha degrada para bloco vazio.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  blocoDoEstadoAtualDoContato,
  lerBlocoDoEstadoAtualDoContato,
} from './estado-atual-do-contato';

describe('blocoDoEstadoAtualDoContato', () => {
  it('Davi: conectado, 5 sites, envio feito — estado entra e vence o histórico', () => {
    const bloco = blocoDoEstadoAtualDoContato({
      estado_atual:
        '{"whatsapp_conectado":true,"sites_prontos":5,"creditos":1,"primeiro_envio_feito":true}',
      estado_atual_em: '2026-12-28T22:45:00-03:00',
    });
    expect(bloco).toContain('Estado atual desta conta');
    expect(bloco).toContain('2026-12-29T01:45:00.000Z');
    expect(bloco).toContain('"sites_prontos":5');
    expect(bloco).toContain('VENCE o histórico');
    expect(bloco).toContain('nunca peça de novo um passo já feito');
  });

  it('data de releitura como Date do driver também entra normalizada', () => {
    const bloco = blocoDoEstadoAtualDoContato({
      estado_atual: 'conectado, 5 sites',
      estado_atual_em: new Date('2026-12-29T01:45:00.000Z'),
    });
    expect(bloco).toContain('Relido em 2026-12-29T01:45:00.000Z.');
  });

  it('estado como objeto vira JSON', () => {
    const bloco = blocoDoEstadoAtualDoContato({
      estado_atual: { whatsapp_conectado: false, sites_prontos: 0 },
    });
    expect(bloco).toContain('"whatsapp_conectado":false');
    expect(bloco).toContain('Sem data de releitura');
  });

  it('sem estado gravado é silêncio, nunca estado inventado', () => {
    expect(blocoDoEstadoAtualDoContato(null)).toBe('');
    expect(blocoDoEstadoAtualDoContato(undefined)).toBe('');
    expect(blocoDoEstadoAtualDoContato({})).toBe('');
    expect(blocoDoEstadoAtualDoContato({ estado_atual: '  ' })).toBe('');
    expect(blocoDoEstadoAtualDoContato({ estado_atual: {} })).toBe('');
    expect(blocoDoEstadoAtualDoContato('texto')).toBe('');
  });

  it('estado gigante é cortado no teto', () => {
    const bloco = blocoDoEstadoAtualDoContato({ estado_atual: 'x'.repeat(10_000) });
    expect(bloco.length).toBeLessThan(5_000);
  });
});

describe('lerBlocoDoEstadoAtualDoContato', () => {
  it('lê do contato da organização neste turno', async () => {
    const query = vi.fn(async (_sql: string, _params: unknown[]) => ({
      rows: [{ custom_fields: { estado_atual: 'conectado, 5 sites' } }],
    }));
    const bloco = await lerBlocoDoEstadoAtualDoContato(
      {
        query: query as unknown as <T>(
          sql: string,
          params: unknown[],
        ) => Promise<{ rows: T[] }>,
      },
      'org-1',
      'contato-1',
    );
    expect(query).toHaveBeenCalledWith(expect.stringContaining('from contacts'), [
      'org-1',
      'contato-1',
    ]);
    expect(bloco).toContain('conectado, 5 sites');
  });

  it('falha de leitura degrada para bloco vazio, sem derrubar o turno', async () => {
    const aoFalhar = vi.fn();
    const bloco = await lerBlocoDoEstadoAtualDoContato(
      {
        query: async () => {
          throw new Error('banco fora');
        },
      },
      'org-1',
      'contato-1',
      aoFalhar,
    );
    expect(bloco).toBe('');
    expect(aoFalhar).toHaveBeenCalledOnce();
  });
});
