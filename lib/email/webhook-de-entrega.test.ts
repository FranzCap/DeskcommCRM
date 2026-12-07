/**
 * O webhook de entrega de e-mail — como o bounce volta e onde fica registrado.
 *
 * O que este arquivo prova:
 *
 *   1. a assinatura Svix é conferida no corpo cru (válida passa; segredo
 *      errado, carimbo velho ou cabeçalho faltando recusam);
 *   2. `email.bounced` vira `devolvido` com o motivo, `email.delivered` vira
 *      `entregue`, `email.complained` vira `reclamado`;
 *   3. `email.opened`, `email.clicked` e `email.sent` são IGNORADOS — "lido"
 *      não é prova (decisão do dono, 05/dez) e o aceite já foi registrado no
 *      envio;
 *   4. evento sem linha correspondente não é erro: volta `sem_linha` sem
 *      tocar no banco além da consulta;
 *   5. a atualização é pela `provider_message_id` — o evento não cai na
 *      linha de outra organização.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  aplicarEventoDeEntrega,
  desfechoDoEvento,
  extrairEventoDeEntrega,
  verificarAssinaturaSvix,
} from "@/lib/email/webhook-de-entrega";

const SEGREDO = "whsec_dGVzdGVzZWNyZXRlMTIzNDU2Nzg5MGFiY2RlZg==";
const AGORA = 1_800_000_000_000;

/** Assina um corpo como o provedor assina: HMAC do `id.timestamp.corpo`. */
function assinar(corpo: string, id = "msg_1", timestamp = String(Math.floor(AGORA / 1000))): string {
  const base64 = SEGREDO.slice("whsec_".length);
  const chave = Buffer.from(base64, "base64");
  const assinatura = createHmac("sha256", chave).update(`${id}.${timestamp}.${corpo}`).digest("base64");
  return `v1,${assinatura}`;
}

/** Dublê do admin que só sabe atualizar `prospecting_email_envios` por `provider_message_id`. */
function adminFake(linhas: Array<{ id: string; organization_id: string; provider_message_id: string }>) {
  const atualizacoes: Array<{ patch: Record<string, unknown>; emailId: string }> = [];
  return {
    atualizacoes,
    from: (tabela: string) => {
      if (tabela !== "prospecting_email_envios") throw new Error(`tabela inesperada: ${tabela}`);
      let patch: Record<string, unknown> = {};
      let emailId = "";
      const cadeia = {
        update: (p: Record<string, unknown>) => {
          patch = p;
          return cadeia;
        },
        eq: (_coluna: string, valor: string) => {
          emailId = valor;
          return cadeia;
        },
        select: () => cadeia,
        maybeSingle: async () => {
          const achada = linhas.find((l) => l.provider_message_id === emailId);
          if (!achada) return { data: null, error: null };
          atualizacoes.push({ patch, emailId });
          return { data: { id: achada.id, organization_id: achada.organization_id }, error: null };
        },
      };
      return cadeia;
    },
  } as unknown as { atualizacoes: typeof atualizacoes; from: (t: string) => unknown };
}

describe("verificarAssinaturaSvix", () => {
  const corpo = JSON.stringify({ type: "email.bounced", data: { email_id: "re_1" } });
  it("assinatura válida passa", () => {
    expect(
      verificarAssinaturaSvix({
        segredo: SEGREDO,
        id: "msg_1",
        timestamp: String(Math.floor(AGORA / 1000)),
        assinatura: assinar(corpo),
        corpo,
        agora: AGORA,
      }),
    ).toBe(true);
  });

  it("segredo errado recusa", () => {
    expect(
      verificarAssinaturaSvix({
        segredo: "whsec_b3V0cm9zZWdyZWRvMDAwMDAwMDAwMDAwMDAwMDAw",
        id: "msg_1",
        timestamp: String(Math.floor(AGORA / 1000)),
        assinatura: assinar(corpo),
        corpo,
        agora: AGORA,
      }),
    ).toBe(false);
  });

  it("carimbo fora da tolerância recusa (replay)", () => {
    expect(
      verificarAssinaturaSvix({
        segredo: SEGREDO,
        id: "msg_1",
        timestamp: String(Math.floor(AGORA / 1000) - 600),
        assinatura: assinar(corpo, "msg_1", String(Math.floor(AGORA / 1000) - 600)),
        corpo,
        agora: AGORA,
      }),
    ).toBe(false);
  });

  it("cabeçalho faltando recusa", () => {
    expect(
      verificarAssinaturaSvix({ segredo: SEGREDO, id: null, timestamp: null, assinatura: null, corpo, agora: AGORA }),
    ).toBe(false);
  });
});

describe("desfechoDoEvento", () => {
  it("delivered → entregue; bounced → devolvido com motivo; complained → reclamado; delayed → adiado", () => {
    expect(desfechoDoEvento("email.delivered")).toEqual({ status: "entregue" });
    expect(desfechoDoEvento("email.bounced", "550 mailbox not found")).toEqual({
      status: "devolvido",
      motivo: "550 mailbox not found",
    });
    expect(desfechoDoEvento("email.complained")).toEqual({ status: "reclamado" });
    expect(desfechoDoEvento("email.delivery_delayed")).toEqual({ status: "adiado" });
  });

  it("sent, opened e clicked são ignorados — 'lido' não é prova", () => {
    expect(desfechoDoEvento("email.sent")).toBeNull();
    expect(desfechoDoEvento("email.opened")).toBeNull();
    expect(desfechoDoEvento("email.clicked")).toBeNull();
  });
});

describe("extrairEventoDeEntrega", () => {
  it("extrai tipo, email_id e motivo do bounce", () => {
    expect(
      extrairEventoDeEntrega({
        type: "email.bounced",
        data: { email_id: "re_1", bounce: { message: "550 mailbox not found" } },
      }),
    ).toEqual({ tipo: "email.bounced", emailId: "re_1", motivo: "550 mailbox not found" });
  });

  it("corpo torto devolve null", () => {
    expect(extrairEventoDeEntrega(null)).toBeNull();
    expect(extrairEventoDeEntrega({ type: "email.bounced" })).toBeNull();
    expect(extrairEventoDeEntrega({ data: { email_id: "re_1" } })).toBeNull();
  });
});

describe("aplicarEventoDeEntrega", () => {
  it("bounce registrado: status devolvido, bounced_at e motivo na linha", async () => {
    const admin = adminFake([{ id: "env-1", organization_id: "org-1", provider_message_id: "re_1" }]);
    const resultado = await aplicarEventoDeEntrega(admin as never, {
      tipo: "email.bounced",
      emailId: "re_1",
      motivo: "550 mailbox not found",
    });
    expect(resultado).toEqual({
      aplicado: true,
      status: "devolvido",
      envioId: "env-1",
      organizationId: "org-1",
    });
    expect(admin.atualizacoes).toHaveLength(1);
    expect(admin.atualizacoes[0]?.patch.status).toBe("devolvido");
    expect(admin.atualizacoes[0]?.patch.motivo_falha).toBe("550 mailbox not found");
    expect(typeof admin.atualizacoes[0]?.patch.bounced_at).toBe("string");
  });

  it("delivered registrado com delivered_at", async () => {
    const admin = adminFake([{ id: "env-1", organization_id: "org-1", provider_message_id: "re_1" }]);
    const resultado = await aplicarEventoDeEntrega(admin as never, { tipo: "email.delivered", emailId: "re_1" });
    expect(resultado).toEqual({
      aplicado: true,
      status: "entregue",
      envioId: "env-1",
      organizationId: "org-1",
    });
    expect(admin.atualizacoes[0]?.patch.delivered_at).toBeDefined();
  });

  it("opened é ignorado sem tocar no banco", async () => {
    const admin = adminFake([{ id: "env-1", organization_id: "org-1", provider_message_id: "re_1" }]);
    const resultado = await aplicarEventoDeEntrega(admin as never, { tipo: "email.opened", emailId: "re_1" });
    expect(resultado).toEqual({ aplicado: false, motivo: "ignorado" });
    expect(admin.atualizacoes).toHaveLength(0);
  });

  it("evento sem linha correspondente volta sem_linha", async () => {
    const admin = adminFake([{ id: "env-1", organization_id: "org-1", provider_message_id: "re_1" }]);
    const resultado = await aplicarEventoDeEntrega(admin as never, { tipo: "email.bounced", emailId: "re_outro", motivo: "550" });
    expect(resultado).toEqual({ aplicado: false, motivo: "sem_linha" });
    expect(admin.atualizacoes).toHaveLength(0);
  });
});
