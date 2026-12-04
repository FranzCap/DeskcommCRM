import { describe, expect, it, vi } from "vitest";

/**
 * O AVISO DO HANDOFF PARADO — o dono fica sabendo, e só uma vez por conversa.
 *
 * O que se prova:
 * - abre o item na Central com `kind='other'` (sem kind novo, sem migration),
 *   `severity='warn'`, `ref_kind='handoff_parado'` e `ref_id` da conversa;
 * - dedup: com um aviso aberto para a conversa, não abre outro;
 * - nunca lança: falha do banco vira log e retorno 0 — o aviso é acessório,
 *   a devolução que o gerou continua valendo;
 * - a resolução fecha o item aberto (é o que `performHumanHandoff` chama
 *   quando uma pessoa assume a conversa de novo).
 */

const avisoWarn = vi.fn();
vi.mock("@/lib/logger", () => ({
  logger: { warn: (...a: unknown[]) => avisoWarn(...a), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  REF_KIND_HANDOFF_PARADO,
  avisarHandoffParado,
  corpoDoAvisoDeHandoffParado,
  duracaoParada,
  resolverAvisoDeHandoffParado,
  tituloDoAvisoDeHandoffParado,
} from "@/lib/escalacao/aviso-de-handoff-parado";

const ORG = "22222222-2222-4222-8222-222222222222";
const CONVERSA = "44444444-4444-4444-8444-444444444444";

function fakeAdmin(jaAberto: boolean, erroDoInsert: { message: string } | null = null) {
  const inserts: Array<Record<string, unknown>> = [];
  const chain: Record<string, (...a: unknown[]) => unknown> = {
    select: () => chain,
    eq: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: jaAberto ? { id: "aviso-1" } : null, error: null }),
    insert: async (linha: unknown) => {
      inserts.push(linha as Record<string, unknown>);
      return { error: erroDoInsert };
    },
  };
  return { admin: { from: () => chain } as never, inserts };
}

describe("duracaoParada — o tempo que o dono lê", () => {
  it("minutos, horas e dias, no singular e no plural", () => {
    expect(duracaoParada(0)).toBe("0 minutos");
    expect(duracaoParada(1)).toBe("1 minuto");
    expect(duracaoParada(45)).toBe("45 minutos");
    expect(duracaoParada(60)).toBe("1 hora");
    expect(duracaoParada(120)).toBe("2 horas");
    expect(duracaoParada(1440)).toBe("1 dia");
    expect(duracaoParada(4320)).toBe("3 dias");
  });
});

describe("o corpo do aviso diz o que aconteceu e o que fazer", () => {
  it("traz o tempo parado, o prazo e a volta da IA", () => {
    const corpo = corpoDoAvisoDeHandoffParado({ minutosParado: 4320, prazoMinutos: 60 });
    expect(corpo).toContain("há 3 dias");
    expect(corpo).toContain("prazo: 1 hora");
    expect(corpo).toContain("voltou a responder sozinho");
    expect(tituloDoAvisoDeHandoffParado()).toContain("IA voltou sozinha");
  });
});

describe("avisarHandoffParado — um aviso por conversa parada", () => {
  it("sem aviso aberto: abre um, com kind 'other' e o ref da conversa", async () => {
    const { admin, inserts } = fakeAdmin(false);
    const criados = await avisarHandoffParado(admin, {
      organizationId: ORG,
      conversationId: CONVERSA,
      minutosParado: 1500,
      prazoMinutos: 1440,
    });
    expect(criados).toBe(1);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      organization_id: ORG,
      kind: "other",
      severity: "warn",
      ref_kind: REF_KIND_HANDOFF_PARADO,
      ref_id: CONVERSA,
    });
    expect(REF_KIND_HANDOFF_PARADO).toBe("handoff_parado");
  });

  it("com aviso aberto: não abre outro", async () => {
    const { admin, inserts } = fakeAdmin(true);
    const criados = await avisarHandoffParado(admin, {
      organizationId: ORG,
      conversationId: CONVERSA,
      minutosParado: 1500,
      prazoMinutos: 1440,
    });
    expect(criados).toBe(0);
    expect(inserts).toHaveLength(0);
  });

  it("falha do banco: não lança, loga e devolve 0", async () => {
    const { admin } = fakeAdmin(false, { message: "banco fora do ar" });
    const criados = await avisarHandoffParado(admin, {
      organizationId: ORG,
      conversationId: CONVERSA,
      minutosParado: 1500,
      prazoMinutos: 1440,
    });
    expect(criados).toBe(0);
    expect(avisoWarn).toHaveBeenCalledTimes(1);
  });
});

describe("resolverAvisoDeHandoffParado — a assunção fecha o aviso", () => {
  it("resolve só o aberto desta conversa", async () => {
    const query = vi.fn(async (_sql: string, _params: unknown[]) => ({ rowCount: 1 }));
    const resolvidos = await resolverAvisoDeHandoffParado({ query } as never, {
      tenantId: ORG,
      conversationId: CONVERSA,
    });
    expect(resolvidos).toBe(1);
    const [sql, params] = query.mock.calls[0]!;
    expect(sql).toContain("status = 'resolved'");
    expect(sql).toContain("status = 'open'");
    expect(params).toEqual([ORG, REF_KIND_HANDOFF_PARADO, CONVERSA]);
  });
});
