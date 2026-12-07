import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import {
  MINUTOS_PARA_ITEM_PRESO_NA_FILA,
  filtrosDaFilaB2BSchema,
  lerItemDaFilaB2B,
  listarItensDaFilaB2B,
  type ItemDaFilaB2B,
} from "./fila-b2b-leitura";

const ORG = "11111111-1111-4111-8111-111111111111";
const ITEM: ItemDaFilaB2B = {
  id: "22222222-2222-4222-8222-222222222222",
  organization_id: ORG,
  tenant_id: 2,
  lead_id: "33333333-3333-4333-8333-333333333333",
  origin: "site_gerado",
  finalidade: "abordagem_inicial",
  priority: 10,
  status: "pending",
  campaign_id: null,
  campaign_name: null,
  channel_session_id: null,
  channel_name: null,
  agent_id: null,
  contact_id: null,
  contact_name: "Padaria Exemplo",
  contact_phone: "+5511999990000",
  conversation_id: null,
  site_url: "https://padaria.test/",
  external_id: null,
  attempts: 0,
  last_error: null,
  reserved_at: null,
  sent_at: null,
  next_send_at: null,
  created_at: "2026-12-06T10:00:00.000Z",
  updated_at: "2026-12-06T10:00:00.000Z",
  lead_title: "Padaria Exemplo",
  travado: false,
};

/** Pool falso que devolve linhas fixas e guarda cada SQL + params chamados. */
function poolFalso(
  linhasDaLista: unknown[] = [ITEM],
  linhasDasContagens: unknown[] = [],
  linhasDosTenants: unknown[] = [{ tenant_id: 2 }],
  linhasDasCampanhas: unknown[] = [],
) {
  const chamadas: { sql: string; params: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    chamadas.push({ sql, params });
    if (sql.includes("count(*)")) return { rows: linhasDasContagens };
    if (sql.includes("DISTINCT q.tenant_id")) return { rows: linhasDosTenants };
    if (sql.includes("DISTINCT c.id")) return { rows: linhasDasCampanhas };
    return { rows: linhasDaLista };
  });
  return { pool: { query } as unknown as pg.Pool, chamadas };
}

describe("fila-b2b-leitura", () => {
  it("lista só da org, mais recentes primeiro, com limite e deslocamento", async () => {
    const { pool, chamadas } = poolFalso([ITEM], [{ status: "pending", total: "1" }]);
    const res = await listarItensDaFilaB2B(pool, ORG, filtrosDaFilaB2BSchema.parse({}));
    expect(res.items).toEqual([ITEM]);
    expect(res.contagens).toEqual({
      por_status: {
        pending: 1,
        reserved: 0,
        sending: 0,
        sent: 0,
        failed: 0,
        replied: 0,
        optout: 0,
        cancelled: 0,
        blocked_lgpd: 0,
      },
      total: 1,
    });
    expect(res.limit).toBe(50);
    expect(res.offset).toBe(0);
    expect(res.tenants).toEqual([2]);
    expect(res.campanhas).toEqual([]);
    const lista = chamadas.find((c) => !c.sql.includes("count(*)"));
    expect(lista).toBeDefined();
    expect(lista?.sql).toContain("q.organization_id = $2");
    expect(lista?.sql).toContain("ORDER BY q.created_at DESC");
    expect(lista?.params[1]).toBe(ORG);
    // Sem filtro de estado, a lista não tem `q.status =`.
    expect(lista?.sql).not.toContain("q.status = $");
  });

  it("o filtro por estado vale na lista e NÃO nas contagens", async () => {
    const { pool, chamadas } = poolFalso(
      [ITEM],
      [
        { status: "pending", total: "2" },
        { status: "failed", total: "1" },
      ],
    );
    const res = await listarItensDaFilaB2B(
      pool,
      ORG,
      filtrosDaFilaB2BSchema.parse({ status: "failed" }),
    );
    expect(res.contagens.total).toBe(3);
    expect(res.contagens.por_status.failed).toBe(1);
    const lista = chamadas.find((c) => !c.sql.includes("count(*)"));
    expect(lista?.sql).toContain("q.status = $");
    expect(lista?.params).toContain("failed");
    const contagens = chamadas.find((c) => c.sql.includes("count(*)"));
    expect(contagens?.sql).not.toContain("q.status = $");
    expect(contagens?.params).not.toContain("failed");
  });

  it("filtros de origem, finalidade, tenant, campanha e busca viram parâmetros", async () => {
    const { pool, chamadas } = poolFalso();
    await listarItensDaFilaB2B(
      pool,
      ORG,
      filtrosDaFilaB2BSchema.parse({
        origin: "hunter_b2b",
        finalidade: "followup",
        tenant_id: "2",
        campaign_id: "44444444-4444-4444-8444-444444444444",
        busca: "Padaria",
        limit: "10",
        offset: "20",
      }),
    );
    const lista = chamadas.find((c) => !c.sql.includes("count(*)"));
    expect(lista?.sql).toContain("q.origin = $");
    expect(lista?.sql).toContain("q.finalidade = $");
    expect(lista?.sql).toContain("q.tenant_id = $");
    expect(lista?.sql).toContain("q.campaign_id = $");
    expect(lista?.sql).toContain("l.title ILIKE $");
    expect(lista?.params).toContain("hunter_b2b");
    expect(lista?.params).toContain("followup");
    expect(lista?.params).toContain(2);
    expect(lista?.params).toContain("%Padaria%");
    expect(lista?.params).toContain(10);
    expect(lista?.params).toContain(20);
  });

  it("o lead casa por texto, e o travado usa o timeout da recuperação", async () => {
    const { pool, chamadas } = poolFalso();
    await listarItensDaFilaB2B(pool, ORG, filtrosDaFilaB2BSchema.parse({}));
    const lista = chamadas.find((c) => !c.sql.includes("count(*)"));
    expect(lista?.sql).toContain("l.id::text = q.lead_id");
    expect(lista?.sql).toContain("q.status IN ('reserved', 'sending')");
    expect(lista?.params[0]).toBe(String(MINUTOS_PARA_ITEM_PRESO_NA_FILA));
  });

  it("o detalhe traz o item e os eventos, na ordem mais recente primeiro", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("prospecting_queue_events"))
        return { rows: [{ event_type: "created", request_id: "r1", payload: {}, created_at: "2026-12-06T10:00:00.000Z" }] };
      return { rows: [ITEM] };
    });
    const pool = { query } as unknown as pg.Pool;
    const res = await lerItemDaFilaB2B(pool, ORG, ITEM.id);
    expect(res?.item).toEqual(ITEM);
    expect(res?.eventos).toHaveLength(1);
    expect(res?.eventos[0]?.event_type).toBe("created");
    const detalhe = query.mock.calls[0]?.[1] as unknown[];
    expect(detalhe[1]).toBe(ORG);
    expect(detalhe[2]).toBe(ITEM.id);
  });

  it("o detalhe de outra org é nulo — a leitura não vaza item alheio", async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) } as unknown as pg.Pool;
    await expect(lerItemDaFilaB2B(pool, ORG, ITEM.id)).resolves.toBeNull();
  });

  it("o schema recusa estado, origem, finalidade, tenant, campanha e paginação inválidos", () => {
    expect(filtrosDaFilaB2BSchema.safeParse({ status: "enviado" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ origin: "manual" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ finalidade: "lembrete" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ tenant_id: "0" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ tenant_id: "abc" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ campaign_id: "nao-uuid" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ offset: "-1" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ busca: "" }).success).toBe(false);
    expect(filtrosDaFilaB2BSchema.safeParse({ limit: "25", offset: "50" }).success).toBe(true);
  });
});
