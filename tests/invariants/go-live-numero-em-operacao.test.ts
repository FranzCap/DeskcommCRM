import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { channelHealthTick } from '@/lib/agent-engine/health/circuit';

/**
 * A trava de número novo (born-held) sai sozinha, no tick, do número que já
 * opera — e de nenhum outro.
 *
 * Invariante porque a regra é SQL (`sessaoJaOperou`, a mesma régua da
 * migration 0793 (b) sem o limite de 31 dias) e porque o que ela promete é o
 * comportamento do tick inteiro contra um Postgres de verdade — um dublê de
 * `query` provaria só que a função sabe chamar um dublê.
 */
const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error('TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)');
}

const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 2,
});

const ORG = '0be7a70b-2574-4000-8000-000000000001';
const id = (n: number): string => `0be7a70b-2574-4000-8000-${String(n).padStart(12, '0')}`;

let seq = 100;

/** Um número com a linha de saúde, o item da Central e, se pedido, saída real. */
async function numero(opts: {
  /** trava já engatada (default true); false = linha nasceu sem hold */
  travaAtiva?: boolean;
  /** abre o item "Número novo aguardando liberação" (default true) */
  item?: boolean;
  /** mensagens: [direção, situação, dias atrás] */
  mensagens?: Array<['inbound' | 'outbound', string, number]>;
}): Promise<string> {
  const sessao = id((seq += 1));
  const contato = id((seq += 1));
  const conversa = id((seq += 1));
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted, status)
     values ($1, $2, $3, '\\x00'::bytea, 'WORKING')`,
    [sessao, ORG, `sessao-golive-op-${seq}`],
  );
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number) values ($1, $2, 'Lead go-live', $3)`,
    [contato, ORG, `+55119000${String(seq).padStart(5, '0')}`],
  );
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id) values ($1, $2, $3, $4)`,
    [conversa, ORG, contato, sessao],
  );
  const travaAtiva = opts.travaAtiva ?? true;
  await pool.query(
    `insert into channel_session_health
       (organization_id, channel_session_id, status, health_hold_active, health_hold_reason, health_held_at, health_released_at)
     values ($1, $2, 'WORKING', $3, 'go_live', case when $3 then now() else null end, null)`,
    [ORG, sessao, travaAtiva],
  );
  if (opts.item ?? true) {
    await pool.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, ref_kind, ref_id)
       values ($1, 'other', 'info', 'item do número', 'number_health', $2)`,
      [ORG, sessao],
    );
  }
  for (const [direcao, situacao, diasAtras] of opts.mensagens ?? []) {
    await pool.query(
      `insert into messages (organization_id, conversation_id, channel_session_id, contact_id, type, direction, status, body, sent_at)
       values ($1, $2, $3, $4, 'text', $5, $6, 'oi', now() - make_interval(days => $7))`,
      [ORG, conversa, sessao, contato, direcao, situacao, diasAtras],
    );
  }
  return sessao;
}

async function estado(sessao: string) {
  const { rows } = await pool.query<{
    travado: boolean;
    razao: string | null;
    liberado: boolean;
    item: string | null;
  }>(
    `select h.health_hold_active as travado, h.health_hold_reason as razao,
            h.health_released_at is not null as liberado,
            (select i.status from agent_inbox_items i
              where i.organization_id = h.organization_id and i.ref_id = h.channel_session_id) as item
     from channel_session_health h
     where h.organization_id = $1 and h.channel_session_id = $2`,
    [ORG, sessao],
  );
  return rows[0]!;
}

const sessoes: Record<string, string> = {};

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name) values ($1, $2, 'Org go-live LTDA', 'Org go-live')`,
    [ORG, 'org-golive-op-1'],
  );
  sessoes.operando = await numero({ mensagens: [['outbound', 'sent', 0]] });
  sessoes.operandoSemTrava = await numero({ travaAtiva: false, item: false, mensagens: [['outbound', 'delivered', 1]] });
  sessoes.novo = await numero({});
  sessoes.soEntrada = await numero({ mensagens: [['inbound', 'received', 0], ['outbound', 'failed', 0]] });
  await channelHealthTick(pool);
});

afterAll(async () => {
  await pool.end();
});

describe('o tick libera sozinho o número que já opera', () => {
  it('trava ativa + item aberto + saída real: trava solta, item fechado', async () => {
    expect(await estado(sessoes.operando!)).toEqual({
      travado: false,
      razao: null,
      liberado: true,
      item: 'resolved',
    });
  });

  it('trava ainda nem engatou + saída real: libera sem engatar nem abrir item', async () => {
    expect(await estado(sessoes.operandoSemTrava!)).toEqual({
      travado: false,
      razao: null,
      liberado: true,
      item: null,
    });
  });
});

describe('o número genuinamente novo continua travado', () => {
  it('sem saída: trava fica, item fica aberto', async () => {
    expect(await estado(sessoes.novo!)).toEqual({
      travado: true,
      razao: 'go_live',
      liberado: false,
      item: 'open',
    });
  });

  it('entrada ou saída que falhou não contam como operação', async () => {
    expect(await estado(sessoes.soEntrada!)).toEqual({
      travado: true,
      razao: 'go_live',
      liberado: false,
      item: 'open',
    });
  });
});
