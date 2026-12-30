import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";

import { PATCH } from "./route";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));

const ORG = "22222222-2222-4222-8222-222222222222";
const DONO = "11111111-1111-4111-8111-111111111111";
const DECISAO = "33333333-3333-4333-8333-333333333333";
const LEAD = "44444444-4444-4444-8444-444444444444";

function banco(resultadoUpdate: { data: unknown; error: null }) {
  const inserts: { tabela: string; linha: Record<string, unknown> }[] = [];
  const from = vi.fn((tabela: string) => ({
    update: vi.fn(() => {
      const cadeia: Record<string, unknown> = {};
      cadeia.eq = vi.fn(() => cadeia);
      cadeia.select = vi.fn(() => ({
        maybeSingle: vi.fn(async () => resultadoUpdate),
      }));
      return cadeia;
    }),
    insert: vi.fn(async (linha: Record<string, unknown>) => {
      inserts.push({ tabela, linha });
      return { data: null, error: null };
    }),
  }));
  return { from, inserts };
}

function pedido(corpo: unknown) {
  return new NextRequest(`http://localhost/api/v1/solar/decisoes/${DECISAO}`, {
    method: "PATCH",
    body: JSON.stringify(corpo),
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireRole).mockResolvedValue({
    ok: true,
    user: { id: DONO },
    org: { orgId: ORG },
  } as never);
});

describe("PATCH /api/v1/solar/decisoes/[id]", () => {
  it("aprovar registra quem decidiu e deixa nota na timeline do lead", async () => {
    const db = banco({
      data: {
        id: DECISAO,
        tipo: "desconto",
        titulo: "Desconto de 5% para fechar hoje",
        lead_id: LEAD,
        valor_cents: 150_000,
        status: "aprovada",
        decidido_por_user_id: DONO,
        decidido_em: "2026-12-28T22:00:00.000Z",
        motivo_decisao: null,
      },
      error: null,
    });
    vi.mocked(createAdminClient).mockReturnValue(db as never);

    const res = await PATCH(pedido({ decisao: "aprovada" }), {
      params: Promise.resolve({ id: DECISAO }),
    });
    expect(res.status).toBe(200);
    const nota = db.inserts.find((i) => i.tabela === "crm_lead_activities");
    expect(nota?.linha.organization_id).toBe(ORG);
    expect(nota?.linha.lead_id).toBe(LEAD);
    expect((nota?.linha.payload as { texto: string }).texto).toContain("aprovada");
  });

  it("decisão já respondida devolve 409 e não registra nota", async () => {
    const db = banco({ data: null, error: null });
    vi.mocked(createAdminClient).mockReturnValue(db as never);

    const res = await PATCH(pedido({ decisao: "recusada" }), {
      params: Promise.resolve({ id: DECISAO }),
    });
    expect(res.status).toBe(409);
    expect(db.inserts).toHaveLength(0);
  });

  it("corpo inválido devolve 400 antes de tocar o banco", async () => {
    const db = banco({ data: null, error: null });
    vi.mocked(createAdminClient).mockReturnValue(db as never);

    const res = await PATCH(pedido({ decisao: "talvez" }), {
      params: Promise.resolve({ id: DECISAO }),
    });
    expect(res.status).toBe(400);
    expect(db.from).not.toHaveBeenCalled();
  });
});
