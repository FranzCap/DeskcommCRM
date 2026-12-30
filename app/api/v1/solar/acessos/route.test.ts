import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";

import { POST } from "./route";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/crypto/aes_gcm", () => ({
  encryptKey: vi.fn((texto: string) => ({
    ciphertext: Buffer.from(`cifrado:${texto.length}`),
    iv: Buffer.from("iv"),
    tag: Buffer.from("tag"),
    last4: texto.slice(-4),
  })),
  bufToBytea: vi.fn((buf: Buffer) => `\\x${buf.toString("hex")}`),
}));

const ORG = "22222222-2222-4222-8222-222222222222";
const DONO = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireRole).mockResolvedValue({
    ok: true,
    user: { id: DONO },
    org: { orgId: ORG },
  } as never);
});

describe("POST /api/v1/solar/acessos", () => {
  it("grava a senha cifrada e a resposta nunca traz a senha", async () => {
    const inserts: { tabela: string; linha: Record<string, unknown> }[] = [];
    const salvo = {
      id: "55555555-5555-4555-8555-555555555555",
      sistema: "i.Sales",
      rotulo: null,
      url: null,
      usuario: "operacao.empresa",
      senha_last4: "redo",
      status: "pendente",
      criado_por_user_id: DONO,
      revogado_por_user_id: null,
      revogado_em: null,
      created_at: "2026-12-28T22:00:00.000Z",
      updated_at: "2026-12-28T22:00:00.000Z",
    };
    const from = vi.fn((tabela: string) => ({
      insert: vi.fn((linha: Record<string, unknown>) => {
        inserts.push({ tabela, linha });
        return {
          select: vi.fn(() => ({ single: vi.fn(async () => ({ data: salvo, error: null })) })),
          then: (resolve: (v: unknown) => void) => resolve({ data: null, error: null }),
        };
      }),
    }));
    vi.mocked(createAdminClient).mockReturnValue({ from } as never);

    const res = await POST(
      new NextRequest("http://localhost/api/v1/solar/acessos", {
        method: "POST",
        body: JSON.stringify({
          sistema: "i.Sales",
          usuario: "operacao.empresa",
          senha: "segredo",
        }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(res.status).toBe(201);
    const corpo = await res.json();
    expect(JSON.stringify(corpo)).not.toContain("segredo");
    expect(corpo.data.senha_last4).toBe("redo");

    const gravado = inserts.find((i) => i.tabela === "solar_acessos_externos")?.linha;
    expect(gravado?.organization_id).toBe(ORG);
    expect(String(gravado?.senha_encrypted)).not.toContain("segredo");
    // Registro de acesso nasce junto: quem cadastrou, quando, o quê.
    const registro = inserts.find((i) => i.tabela === "solar_acessos_externos_registros")?.linha;
    expect(registro?.o_que).toBe("cadastrou");
    expect(registro?.quem_user_id).toBe(DONO);
  });
});
