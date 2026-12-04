/**
 * `buscarSessaoPorRef` resolve a sessão pelo ref sem que a feature precise
 * saber de qual coluna o ref sai — a coluna é detalhe do provider.
 *
 * Este arquivo mora em `lib/channels/` (zona permitida do lint de canal), por
 * isso o fake pode escrever `provider: "waha"` e `waha_session_name` à vontade;
 * fora daqui, nem o teste do drenador pode — ele mocka o helper.
 */
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { buscarSessaoPorRef } from "./sessao-por-ref";

const REF = "org_teste_suporte_123";

function linhaWaha(ref: string, arquivada: boolean): Record<string, unknown> {
  return {
    id: "sessao-1",
    organization_id: "org-suporte",
    status: "WORKING",
    provider: "waha",
    waha_session_name: ref,
    archived_at: arquivada ? "2026-01-01T00:00:00.000Z" : null,
  };
}

function adminFalso(linhas: Array<Record<string, unknown>>, erro: string | null = null) {
  let condicao: [string, unknown] | null = null;
  const builder: Record<string, unknown> = {};
  builder["select"] = () => builder;
  builder["is"] = (coluna: string, valor: unknown) => {
    condicao = [coluna, valor];
    return builder;
  };
  builder["then"] = (ok: (v: unknown) => unknown) => {
    if (erro) return ok({ data: null, error: { message: erro } });
    const filtradas = condicao ? linhas.filter((l) => l[condicao![0]] === condicao![1]) : linhas;
    return ok({ data: filtradas, error: null });
  };
  return { from: () => builder } as unknown as SupabaseClient;
}

describe("buscarSessaoPorRef", () => {
  it("acha a sessão pelo ref entre várias linhas, com id/org/status", async () => {
    const outra = {
      id: "sessao-2",
      organization_id: "org-outra",
      status: "WORKING",
      provider: "meta_cloud",
      meta_phone_number_id: "outro-ref",
      archived_at: null,
    };
    const achada = await buscarSessaoPorRef(adminFalso([outra, linhaWaha(REF, false)]), REF);
    expect(achada).toEqual({ id: "sessao-1", organization_id: "org-suporte", status: "WORKING" });
  });

  it("retorna null quando nenhum ref casa", async () => {
    const achada = await buscarSessaoPorRef(adminFalso([linhaWaha("outro-ref", false)]), REF);
    expect(achada).toBeNull();
  });

  it("ignora a linha arquivada, mesmo com o ref certo", async () => {
    const achada = await buscarSessaoPorRef(adminFalso([linhaWaha(REF, true)]), REF);
    expect(achada).toBeNull();
  });

  it("retorna null quando a leitura falha", async () => {
    const achada = await buscarSessaoPorRef(adminFalso([linhaWaha(REF, false)], "banco fora do ar"), REF);
    expect(achada).toBeNull();
  });
});
