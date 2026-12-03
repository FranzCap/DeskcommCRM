import { describe, expect, it, vi } from 'vitest';

import { agenteDaFilaDaConversa } from './agente-da-fila';

/**
 * O CONTRATO DE SQL DO DEGRAU 0c — o que o teste de `resolveTurnAgent` não
 * consegue ver, porque lá o banco é um dublê.
 *
 * A mesma régua dos degraus de campanha (`agente-da-campanha.test.ts`):
 *
 *  1. **`organization_id = $1`** e **`conversation_id = $2`**. Sem o recorte
 *     pela organização, a leitura atravessa organizações: o turno de uma
 *     empresa responderia pelo agente da fila de outra.
 *  2. **Nenhuma escrita**: `select` puro, sem carimbo de uso único. O turno
 *     adiado pela janela anti-ban não tira a conversa do agente.
 *  3. **O item mais recente vence** (`created_at desc limit 1`): é o da
 *     abordagem que criou a conversa — o follow-up carrega o mesmo agente,
 *     então a ordem não troca o dono.
 *  4. **Só item com agente** (`agent_id is not null`): ingestão anterior ao
 *     rewire não tem agente gravado e não pode virar dono da conversa.
 */
function pool(rows: Array<Record<string, unknown>>) {
  const query = vi.fn(async (_sql: string, _values: unknown[]) => ({ rows }));
  return { query } as never;
}

const ORG = 'org-1';
const CONVERSA = 'conv-1';

describe('agenteDaFilaDaConversa — quem abordou atende a resposta', () => {
  it('lê o agente do item da fila que criou a conversa, recortado pela organização', async () => {
    const db = pool([{ agent_id: 'b2b00000-0000-4000-a000-000000000001' }]) as unknown as {
      query: ReturnType<typeof vi.fn>;
    };

    const id = await agenteDaFilaDaConversa(db as never, ORG, CONVERSA);

    expect(id).toBe('b2b00000-0000-4000-a000-000000000001');
    const [sql, values] = db.query.mock.calls[0]!;
    expect(sql).toContain('from prospecting_queue_items q');
    expect(sql).toContain('q.organization_id = $1');
    expect(sql).toContain('q.conversation_id = $2');
    expect(sql).toContain('q.agent_id is not null');
    expect(sql).toContain('order by q.created_at desc');
    expect(sql).toContain('limit 1');
    expect(sql).not.toContain('update');
    expect(values).toEqual([ORG, CONVERSA]);
  });

  it('conversa que não nasceu da fila devolve `null`', async () => {
    await expect(agenteDaFilaDaConversa(pool([]) as never, ORG, CONVERSA)).resolves.toBeNull();
  });

  it('item sem agente (ingestão anterior ao rewire) devolve `null`', async () => {
    await expect(
      agenteDaFilaDaConversa(pool([{ agent_id: null }]) as never, ORG, CONVERSA),
    ).resolves.toBeNull();
  });

  it('erro de consulta não derruba o turno', async () => {
    const db = {
      query: vi.fn(async () => {
        throw new Error('db fora do ar');
      }),
    } as never;
    await expect(agenteDaFilaDaConversa(db, ORG, CONVERSA)).resolves.toBeNull();
  });
});
