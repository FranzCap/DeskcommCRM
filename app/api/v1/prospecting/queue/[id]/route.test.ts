import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Leitura from "@/lib/prospecting/fila-b2b-leitura";
import { NextRequest } from "next/server";

/** GET /api/v1/prospecting/queue/[id] — o detalhe: auth, id e o 404 de outra org. */

const deps = vi.hoisted(() => ({
  auth: vi.fn(),
  ler: vi.fn(),
}));

vi.mock("@/lib/api/auth-dual", () => ({ resolveAuthDual: deps.auth }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/prospecting/fila-b2b-leitura", async () => {
  const actual = await vi.importActual<typeof Leitura>(
    "@/lib/prospecting/fila-b2b-leitura",
  );
  return { ...actual, lerItemDaFilaB2B: deps.ler };
});

import { GET } from "./route";

const ORG = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

function get(id: string) {
  return new NextRequest(`http://localhost/api/v1/prospecting/queue/${id}`, { method: "GET" });
}

beforeEach(() => {
  vi.clearAllMocks();
  deps.auth.mockResolvedValue({ ok: true, organizationId: ORG });
  deps.ler.mockResolvedValue({ item: { id: ID }, eventos: [] });
});

describe("GET /api/v1/prospecting/queue/[id]", () => {
  it("sem auth, devolve a resposta da autorização sem ler nada", async () => {
    const negada = new Response("negado", { status: 401 });
    deps.auth.mockResolvedValue({ ok: false, response: negada });
    const res = await GET(get(ID), { params: Promise.resolve({ id: ID }) });
    expect(res.status).toBe(401);
    expect(deps.ler).not.toHaveBeenCalled();
  });

  it("devolve o item com os eventos quando é da org", async () => {
    const res = await GET(get(ID), { params: Promise.resolve({ id: ID }) });
    expect(res.status).toBe(200);
    expect(deps.ler).toHaveBeenCalledWith(expect.anything(), ORG, ID);
    const corpo = (await res.json()) as { data: { item: { id: string } } };
    expect(corpo.data.item.id).toBe(ID);
  });

  it("id fora do formato é 422", async () => {
    const res = await GET(get("nao-uuid"), { params: Promise.resolve({ id: "nao-uuid" }) });
    expect(res.status).toBe(422);
    expect(deps.ler).not.toHaveBeenCalled();
  });

  it("item de outra org é 404, igual a inexistente", async () => {
    deps.ler.mockResolvedValue(null);
    const res = await GET(get(ID), { params: Promise.resolve({ id: ID }) });
    expect(res.status).toBe(404);
    const corpo = (await res.json()) as { error: { code: string } };
    expect(corpo.error.code).toBe("not_found");
  });
});
