/**
 * O `enviar_email` do turno — a ferramenta nativa que manda e-mail ao lead.
 *
 * O que este arquivo prova:
 *
 *   1. sem e-mail no contato → erro de ENSINO (`email_sem_email`), sem envio;
 *   2. recusa registrada → erro de ENSINO, sem envio;
 *   3. envio ok → `{ ok: true, email_id }` e a linha de entrega em `aceito`
 *      (com `queue_item_id` nulo — não nasceu da fila);
 *   4. falha do transporte → erro de ENSINO (nunca exceção — exceção mataria
 *      o turno) e a linha de entrega em `falhou`;
 *   5. assunto ou corpo vazio → erro de ENSINO, sem envio.
 *
 * O transporte é INJETADO de propósito: este teste mede a ferramenta, não a
 * Resend nem o SMTP.
 */
import { describe, expect, it, vi } from "vitest";

import { executarEnvioDeEmailDoTurno } from "@/lib/agent-engine/agent/enviar-email-do-turno";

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

const INPUT = {
  organizationId: "org-1",
  contactId: "contact-1",
  conversationId: "conv-1",
  assunto: "Seu site está pronto",
  corpo: "Olá! Preparamos uma proposta para a sua empresa.",
};

describe("executarEnvioDeEmailDoTurno", () => {
  it("envio ok: devolve o id e registra o aceite sem item da fila", async () => {
    const admin = adminFake(contato());
    const pedidos: Array<Record<string, unknown>> = [];
    const enviar = vi.fn(async (_admin: unknown, _org: unknown, p: Record<string, unknown>) => {
      pedidos.push(p);
      return { ok: true as const, id: "re_1", via: "resend" as const };
    });
    const resultado = await executarEnvioDeEmailDoTurno({ admin: admin as never, enviar: enviar as never }, INPUT);

    expect(resultado).toEqual({ ok: true, email_id: "re_1", via: "resend" });
    expect(enviar).toHaveBeenCalledOnce();
    const pedido = pedidos[0];
    expect(pedido?.to).toBe("lead@empresa.com");
    expect(pedido?.subject).toBe("Seu site está pronto");

    const entrega = admin.inseridos.find((i) => i.tabela === "prospecting_email_envios");
    expect(entrega?.linha.status).toBe("aceito");
    expect(entrega?.linha.provider_message_id).toBe("re_1");
    expect(entrega?.linha.queue_item_id).toBeNull();
  });

  it("sem e-mail no contato: erro de ensino, sem envio e sem registro", async () => {
    const admin = adminFake(contato({ email: null }));
    const enviar = vi.fn(async () => ({ ok: true as const, id: "re_1", via: "resend" as const }));
    const resultado = await executarEnvioDeEmailDoTurno({ admin: admin as never, enviar: enviar as never }, INPUT);

    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.error.code).toBe("email_sem_email");
    expect(enviar).not.toHaveBeenCalled();
    expect(admin.inseridos).toHaveLength(0);
  });

  it("recusa registrada: erro de ensino, sem envio", async () => {
    const admin = adminFake(contato({ consent: { marketing: { declined_at: "2026-12-01T00:00:00Z" } } }));
    const enviar = vi.fn(async () => ({ ok: true as const, id: "re_1", via: "resend" as const }));
    const resultado = await executarEnvioDeEmailDoTurno({ admin: admin as never, enviar: enviar as never }, INPUT);

    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.error.code).toBe("email_recusa");
    expect(enviar).not.toHaveBeenCalled();
  });

  it("falha do transporte: erro de ensino (não exceção) e linha em falhou", async () => {
    const admin = adminFake(contato());
    const enviar = vi.fn(async () => ({
      ok: false as const,
      error: "send_failed" as const,
      details: "boom",
      via: "smtp" as const,
    }));
    const resultado = await executarEnvioDeEmailDoTurno({ admin: admin as never, enviar: enviar as never }, INPUT);

    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.error.code).toBe("email_send_failed");
    const entrega = admin.inseridos.find((i) => i.tabela === "prospecting_email_envios");
    expect(entrega?.linha.status).toBe("falhou");
    expect(entrega?.linha.via).toBe("smtp");
  });

  it("assunto ou corpo vazio: erro de ensino, sem envio", async () => {
    const admin = adminFake(contato());
    const enviar = vi.fn(async () => ({ ok: true as const, id: "re_1", via: "resend" as const }));
    const resultado = await executarEnvioDeEmailDoTurno(
      { admin: admin as never, enviar: enviar as never },
      { ...INPUT, corpo: "   " },
    );
    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.error.code).toBe("email_vazio");
    expect(enviar).not.toHaveBeenCalled();
  });
});
