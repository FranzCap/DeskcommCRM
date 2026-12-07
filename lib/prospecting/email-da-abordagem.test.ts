/**
 * O e-mail da abordagem da fila B2B — o mesmo item, o mesmo texto, o segundo canal.
 *
 * O que este arquivo prova:
 *
 *   1. o assunto é a primeira frase do texto do agente (teto de 78);
 *   2. o corpo HTML escapa marcação (texto do lead não vira tag);
 *   3. lead COM e-mail → o e-mail sai com o mesmo texto do WhatsApp, o
 *      aceite é registrado (linha de entrega com `provider_message_id` +
 *      `status: 'aceito'`) e o evento `email_enviado` entra na trilha;
 *   4. lead SEM e-mail → `sem_email`: o transporte nem é chamado, nada é
 *      registrado — só WhatsApp, como antes;
 *   5. bloqueio e recusa registrada → não envia;
 *   6. falha do transporte → `falhou`, com a linha de entrega em `falhou`
 *      e o evento `email_falhou` — a falha do e-mail é fato registrado, não
 *      exceção.
 *
 * O transporte é INJETADO de propósito: este teste mede o passo da fila, não
 * a Resend nem o SMTP.
 */
import { describe, expect, it, vi } from "vitest";

import {
  assuntoDaAbordagem,
  corpoHtmlDaAbordagem,
  emailValido,
  enviarEmailDaAbordagem,
  resolverEmailDoContato,
} from "@/lib/prospecting/email-da-abordagem";

const ORG = "org-1";
const TEXTO = "Olá! A Energia Solar é referência em Campina Grande. Posso mostrar como o site novo ajuda a fechar mais orçamentos?";

/** Linha de `contacts` como o banco a guarda. */
function contato(override: Record<string, unknown> = {}) {
  return {
    email: "lead@empresa.com",
    is_blocked: false,
    consent: { marketing: { granted_at: "2026-12-01T00:00:00Z" } },
    is_anonymized: false,
    ...override,
  };
}

/** Dublê do admin: lê `contacts`/`organizations`, grava `prospecting_email_envios`. */
function adminFake(linhaDoContato: Record<string, unknown> | null) {
  const inseridos: Array<{ tabela: string; linha: Record<string, unknown> }> = [];
  return {
    inseridos,
    from: (tabela: string) => {
      const restantes = tabela === "contacts" && linhaDoContato ? [linhaDoContato] : [];
      const cadeia = {
        select: () => cadeia,
        eq: () => cadeia,
        maybeSingle: async () => ({ data: restantes[0] ?? null, error: null }),
        insert: async (linha: Record<string, unknown>) => {
          inseridos.push({ tabela, linha });
          return { error: null };
        },
      };
      return cadeia;
    },
  } as unknown as {
    inseridos: Array<{ tabela: string; linha: Record<string, unknown> }>;
    from: (t: string) => unknown;
  };
}

/** Dublê do pool: só grava as queries (a trilha do item). */
function poolFake() {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  return {
    queries,
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      return { rows: [] };
    }),
  } as unknown as { queries: Array<{ sql: string; values?: unknown[] }>; query: (...args: unknown[]) => Promise<{ rows: unknown[] }> };
}

const INPUT = {
  organizationId: ORG,
  queueItemId: "q-1",
  contactId: "contact-1",
  conversationId: "conv-1",
  finalidade: "abordagem_inicial",
  texto: TEXTO,
  requestId: "req-1",
};

describe("assuntoDaAbordagem", () => {
  it("é a primeira frase do texto", () => {
    expect(assuntoDaAbordagem(TEXTO)).toBe("Olá!");
  });

  it("corta no teto sem estourar a linha do cliente de e-mail", () => {
    const longo = `${"a".repeat(200)}. Resto.`;
    expect(assuntoDaAbordagem(longo).length).toBeLessThanOrEqual(78);
  });

  it("texto vazio devolve vazio", () => {
    expect(assuntoDaAbordagem("   ")).toBe("");
  });
});

describe("corpoHtmlDaAbordagem", () => {
  it("escapa marcação e mantém as quebras de linha", () => {
    expect(corpoHtmlDaAbordagem("Oi <script>alert(1)</script>\nSegunda linha")).toBe(
      "Oi &lt;script&gt;alert(1)&lt;/script&gt;<br />\nSegunda linha",
    );
  });
});

describe("emailValido", () => {
  it("aceita endereço com cara de endereço e recusa o resto", () => {
    expect(emailValido("lead@empresa.com")).toBe("lead@empresa.com");
    expect(emailValido("  lead@empresa.com  ")).toBe("lead@empresa.com");
    expect(emailValido("sem-arroba")).toBeNull();
    expect(emailValido(null)).toBeNull();
  });
});

describe("resolverEmailDoContato", () => {
  it("devolve o e-mail do contato", async () => {
    expect(await resolverEmailDoContato(adminFake(contato()) as never, ORG, "contact-1")).toEqual({
      ok: true,
      email: "lead@empresa.com",
    });
  });

  it("sem e-mail → sem_email", async () => {
    expect(await resolverEmailDoContato(adminFake(contato({ email: null })) as never, ORG, "contact-1")).toEqual({
      ok: false,
      motivo: "sem_email",
    });
  });

  it("bloqueado e recusa registrada não enviam", async () => {
    expect(await resolverEmailDoContato(adminFake(contato({ is_blocked: true })) as never, ORG, "contact-1")).toEqual({
      ok: false,
      motivo: "bloqueado",
    });
    expect(
      await resolverEmailDoContato(
        adminFake(contato({ consent: { marketing: { declined_at: "2026-12-01T00:00:00Z" } } })) as never,
        ORG,
        "contact-1",
      ),
    ).toEqual({ ok: false, motivo: "recusa" });
  });

  it("anonimizado não envia", async () => {
    expect(await resolverEmailDoContato(adminFake(contato({ is_anonymized: true })) as never, ORG, "contact-1")).toEqual({
      ok: false,
      motivo: "anonimizado",
    });
  });
});

describe("enviarEmailDaAbordagem", () => {
  it("lead com e-mail: envia com o mesmo texto, registra o aceite e o evento", async () => {
    const admin = adminFake(contato());
    const pool = poolFake();
    const pedidos: Array<Record<string, unknown>> = [];
    const enviar = vi.fn(async (_admin: unknown, _org: unknown, p: Record<string, unknown>) => {
      pedidos.push(p);
      return { ok: true as const, id: "re_abc123", via: "resend" as const };
    });
    const resultado = await enviarEmailDaAbordagem({ admin: admin as never, pool: pool as never, enviar: enviar as never }, INPUT);

    expect(resultado).toEqual({ status: "enviado", emailId: "re_abc123", via: "resend" });
    expect(enviar).toHaveBeenCalledOnce();
    const pedido = pedidos[0];
    expect(pedido?.to).toBe("lead@empresa.com");
    expect(pedido?.subject).toBe("Olá!");
    expect(pedido?.text).toBe(TEXTO);

    const entrega = admin.inseridos.find((i) => i.tabela === "prospecting_email_envios");
    expect(entrega?.linha.status).toBe("aceito");
    expect(entrega?.linha.provider_message_id).toBe("re_abc123");
    expect(entrega?.linha.queue_item_id).toBe("q-1");
    expect(entrega?.linha.via).toBe("resend");

    const evento = pool.queries.find((q) => q.sql.includes("prospecting_queue_events"));
    expect(evento?.values?.[2]).toBe("email_enviado");
  });

  it("lead sem e-mail: sem_email, transporte nem chamado, nada registrado", async () => {
    const admin = adminFake(contato({ email: null }));
    const pool = poolFake();
    const enviar = vi.fn(async () => ({ ok: true as const, id: "re_1", via: "resend" as const }));
    const resultado = await enviarEmailDaAbordagem({ admin: admin as never, pool: pool as never, enviar: enviar as never }, INPUT);

    expect(resultado).toEqual({ status: "sem_email", motivo: "sem_email" });
    expect(enviar).not.toHaveBeenCalled();
    expect(admin.inseridos).toHaveLength(0);
    expect(pool.queries).toHaveLength(0);
  });

  it("falha do transporte: falhou, com a linha em falhou e o evento email_falhou", async () => {
    const admin = adminFake(contato());
    const pool = poolFake();
    const enviar = vi.fn(async () => ({
      ok: false as const,
      error: "dominio_nao_verificado" as const,
      details: "domain is not verified",
      via: "resend" as const,
    }));
    const resultado = await enviarEmailDaAbordagem({ admin: admin as never, pool: pool as never, enviar: enviar as never }, INPUT);

    expect(resultado).toEqual({ status: "falhou", motivo: "dominio_nao_verificado" });
    const entrega = admin.inseridos.find((i) => i.tabela === "prospecting_email_envios");
    expect(entrega?.linha.status).toBe("falhou");
    expect(entrega?.linha.motivo_falha).toBe("dominio_nao_verificado");
    const evento = pool.queries.find((q) => q.sql.includes("prospecting_queue_events"));
    expect(evento?.values?.[2]).toBe("email_falhou");
  });

  it("texto vazio não envia", async () => {
    const admin = adminFake(contato());
    const pool = poolFake();
    const enviar = vi.fn(async () => ({ ok: true as const, id: "re_1", via: "resend" as const }));
    const resultado = await enviarEmailDaAbordagem(
      { admin: admin as never, pool: pool as never, enviar: enviar as never },
      { ...INPUT, texto: "   " },
    );
    expect(resultado).toEqual({ status: "falhou", motivo: "texto_vazio" });
    expect(enviar).not.toHaveBeenCalled();
  });
});
