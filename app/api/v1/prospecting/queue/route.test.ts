import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Leitura from "@/lib/prospecting/fila-b2b-leitura";
import { NextRequest } from "next/server";

/**
 * GET /api/v1/prospecting/queue — a lista da fila: auth, filtros e o org da
 * autorização (nunca do pedido).
 */

const deps = vi.hoisted(() => ({
  auth: vi.fn(),
  listar: vi.fn(),
}));

vi.mock("@/lib/api/auth-dual", () => ({ resolveAuthDual: deps.auth }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/prospecting/fila-b2b-leitura", async () => {
  const actual = await vi.importActual<typeof Leitura>(
    "@/lib/prospecting/fila-b2b-leitura",
  );
  return { ...actual, listarItensDaFilaB2B: deps.listar };
});

import { GET } from "./route";

const ORG = "11111111-1111-4111-8111-111111111111";

function get(url: string) {
  return new NextRequest(`http://localhost${url}`, { method: "GET" });
}

beforeEach(() => {
  vi.clearAllMocks();
  deps.auth.mockResolvedValue({ ok: true, organizationId: ORG });
  deps.listar.mockResolvedValue({ items: [], contagens: { por_status: {}, total: 0 }, limit: 50, offset: 0 });
});

describe("GET /api/v1/prospecting/queue", () => {
  it("sem auth, devolve a resposta da autorização sem ler nada", async () => {
    const negada = new Response("negado", { status: 401 });
    deps.auth.mockResolvedValue({ ok: false, response: negada });
    const res = await GET(get("/api/v1/prospecting/queue"));
    expect(res.status).toBe(401);
    expect(deps.listar).not.toHaveBeenCalled();
  });

  it("lê a fila da org autorizada, com os filtros validados", async () => {
    const res = await GET(get("/api/v1/prospecting/queue?status=failed&tenant_id=2&limit=10"));
    expect(res.status).toBe(200);
    expect(deps.listar).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      expect.objectContaining({ status: "failed", tenant_id: 2, limit: 10 }),
    );
    const corpo = (await res.json()) as { data: { items: unknown[] } };
    expect(corpo.data.items).toEqual([]);
  });

  it("filtro inválido é 422 e não chega na leitura", async () => {
    const res = await GET(get("/api/v1/prospecting/queue?status=enviado"));
    expect(res.status).toBe(422);
    const corpo = (await res.json()) as { error: { code: string } };
    expect(corpo.error.code).toBe("validation_failed");
    expect(deps.listar).not.toHaveBeenCalled();
  });

  it("falha da leitura é 500 sem vazar o erro", async () => {
    deps.listar.mockRejectedValue(new Error("boom interno"));
    const res = await GET(get("/api/v1/prospecting/queue"));
    expect(res.status).toBe(500);
    const corpo = (await res.json()) as { error: { code: string; message: string } };
    expect(corpo.error.code).toBe("internal_error");
    expect(corpo.error.message).not.toContain("boom");
  });
});
