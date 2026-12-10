/**
 * PRIMEIRO CONTATO vs CONVERSA COM HISTÓRICO (#82, 10/dez/2026).
 *
 * Regra do dono: o throttle anti-ban de 12–14 min vale SÓ para a primeira
 * mensagem. Depois que o cliente já está conversando (tem histórico, já
 * respondeu), a resposta sai imediata, sem freio. "Tem histórico" = já existe
 * inbound do lead na conversa.
 */
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import {
  conversaTemHistorico,
  conversaTemHistoricoNoBanco,
} from './conversa-com-historico';
import type { LeadContextMessage } from '../edge/crm/get-lead-context';

function mensagem(direction: 'inbound' | 'outbound', body = 'oi'): LeadContextMessage {
  return { direction, body, sent_at: '2026-12-10T15:00:00.000Z' } as LeadContextMessage;
}

describe('conversaTemHistorico (mensagens do turno)', () => {
  it('sem mensagens: primeiro contato — o freio fica', () => {
    expect(conversaTemHistorico([])).toBe(false);
    expect(conversaTemHistorico(undefined)).toBe(false);
    expect(conversaTemHistorico(null)).toBe(false);
  });

  it('só outbound nosso: primeiro contato — o freio fica', () => {
    expect(conversaTemHistorico([mensagem('outbound', 'Olá! Franz, da FraLib.')])).toBe(false);
  });

  it('qualquer inbound do lead: conversa com histórico — sem freio', () => {
    expect(
      conversaTemHistorico([mensagem('outbound', 'Olá!'), mensagem('inbound', 'quanto custa?')]),
    ).toBe(true);
  });

  it('inbound sem texto (áudio, foto, figurinha): o lead falou — tem histórico', () => {
    expect(conversaTemHistorico([mensagem('inbound', '')])).toBe(true);
  });
});

describe('conversaTemHistoricoNoBanco (last_inbound_at)', () => {
  function poolCom(linhas: ({ last_inbound_at: Date | null } | undefined)[]) {
    const query = vi.fn(async () => ({ rows: linhas }));
    return {
      pool: { query } as unknown as pg.Pool,
      query,
    };
  }

  it('last_inbound_at presente: tem histórico', async () => {
    const { pool, query } = poolCom([{ last_inbound_at: new Date('2026-12-10T15:14:23.000Z') }]);
    await expect(
      conversaTemHistoricoNoBanco(pool, {
        tenantId: 'org-1',
        leadId: 'lead-1',
        channelSessionId: 'sess-1',
      }),
    ).resolves.toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('last_inbound_at'), [
      'org-1',
      'lead-1',
      'sess-1',
    ]);
  });

  it('last_inbound_at nulo: primeiro contato', async () => {
    const { pool } = poolCom([{ last_inbound_at: null }]);
    await expect(
      conversaTemHistoricoNoBanco(pool, {
        tenantId: 'org-1',
        leadId: 'lead-1',
        channelSessionId: 'sess-1',
      }),
    ).resolves.toBe(false);
  });

  it('sem conversa: primeiro contato', async () => {
    const { pool } = poolCom([]);
    await expect(
      conversaTemHistoricoNoBanco(pool, {
        tenantId: 'org-1',
        leadId: 'lead-1',
        channelSessionId: 'sess-1',
      }),
    ).resolves.toBe(false);
  });
});
