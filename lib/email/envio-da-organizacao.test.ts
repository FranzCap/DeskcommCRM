/**
 * O envio de e-mail da organização — a escolha de transporte num lugar só.
 *
 * O que este arquivo prova:
 *
 *   1. conta Resend da organização conectada → o envio sai por ela (o
 *      domínio no `From:` é o dela), com `via: "resend"` e o id do provedor;
 *   2. sem conta → cai no roteador da plataforma (SMTP, senão Resend), e o
 *      roteador é o único transporte chamado;
 *   3. conta ilegível (cifra torta) → recusa com `conta_de_email_indisponivel`
 *      e NENHUM transporte é chamado — nunca troca o remetente em silêncio;
 *   4. o remetente da organização vem de `organizations.settings` (nome e
 *      "responder para"); sem configuração, ou com a leitura falhando, o
 *      envio sai com o remetente da plataforma.
 *
 * O transporte é MOCKADO de propósito: este teste mede a ESCOLHA, não a
 * Resend nem o SMTP — quem entrega já tem os testes dele.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// A cifragem da conta Resend precisa da chave ANTES de `lib/env` carregar.
vi.hoisted(() => {
  process.env.AI_CRED_AES_KEY = "iBc1Z2gYaAH4rEHs1dHQ2dvNQ6t4OfrdE1/Y6OSvtZY=";
});

vi.mock("@/lib/email/roteador", () => ({ sendEmail: vi.fn() }));

const { orgSendMock } = vi.hoisted(() => ({ orgSendMock: vi.fn() }));
vi.mock("resend", () => ({
  // `function` (não arrow) para ser CONSTRUÍVEL: o envio faz `new Resend(...)`.
  Resend: vi.fn(function () {
    return { emails: { send: orgSendMock }, domains: { list: vi.fn() } };
  }),
}));

import { sendEmail } from "@/lib/email/roteador";
import { bufToBytea, encryptKey } from "@/lib/crypto/aes_gcm";
import {
  enviarEmailDaOrganizacao,
  remetenteDaOrganizacao,
} from "@/lib/email/envio-da-organizacao";

beforeEach(() => {
  vi.clearAllMocks();
});

const enviarPelaPlataforma = vi.mocked(sendEmail);

const CHAVE_ORG = "re_chave_da_organizacao_para_teste_123456";

/** Linha de `organization_resend_accounts` como o banco a guarda. */
function linhaDaContaOrg() {
  const env = encryptKey(CHAVE_ORG);
  return {
    organization_id: "org-1",
    from_email: "contato@empresa.com.br",
    api_key_ciphertext: bufToBytea(env.ciphertext),
    api_key_iv: bufToBytea(env.iv),
    api_key_tag: bufToBytea(env.tag),
  };
}

/** Dublê mínimo de consulta PostgREST: aplica os `.eq` e devolve a linha. */
function tabela(linhas: Array<Record<string, unknown>>, falha?: { code?: string; message: string }) {
  let restantes = [...linhas];
  const consulta = {
    select: () => consulta,
    eq: (coluna: string, valor: unknown) => {
      restantes = restantes.filter((l) => l[coluna] === valor);
      return consulta;
    },
    maybeSingle: async () =>
      falha ? { data: null, error: falha } : { data: restantes[0] ?? null, error: null },
  };
  return consulta;
}

/** O admin que o helper recebe: conta Resend + settings da organização. */
function adminFake(opcoes: {
  conta?: Record<string, unknown> | null;
  falhaNaConta?: { code?: string; message: string };
  settings?: Record<string, unknown> | null;
  falhaNaOrg?: { code?: string; message: string };
} = {}) {
  return {
    from: (nome: string) => {
      if (nome === "organization_resend_accounts")
        return tabela(opcoes.conta ? [opcoes.conta] : [], opcoes.falhaNaConta);
      if (nome === "organizations")
        return tabela(
          [{ id: "org-1", settings: opcoes.settings ?? null }],
          opcoes.falhaNaOrg,
        );
      throw new Error(`tabela inesperada: ${nome}`);
    },
  } as never;
}

const PEDIDO = {
  to: "lead@empresa.com",
  subject: "Olá, Empresa",
  html: "<p>Olá, Empresa</p>",
  text: "Olá, Empresa",
};

describe("enviarEmailDaOrganizacao", () => {
  it("conta da org conectada: sai pela conta dela, com o id do provedor", async () => {
    orgSendMock.mockResolvedValueOnce({ data: { id: "re_abc123" }, error: null });
    const resultado = await enviarEmailDaOrganizacao(adminFake({ conta: linhaDaContaOrg() }), "org-1", PEDIDO);
    expect(resultado).toEqual({ ok: true, id: "re_abc123", via: "resend" });
    expect(orgSendMock).toHaveBeenCalledOnce();
    expect(enviarPelaPlataforma).not.toHaveBeenCalled();
    const args = orgSendMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(args.from).toContain("contato@empresa.com.br");
    expect(args.to).toBe("lead@empresa.com");
  });

  it("sem conta: cai no roteador da plataforma", async () => {
    enviarPelaPlataforma.mockResolvedValueOnce({ ok: true, id: "smtp-1", via: "smtp" });
    const resultado = await enviarEmailDaOrganizacao(adminFake({}), "org-1", PEDIDO);
    expect(resultado).toEqual({ ok: true, id: "smtp-1", via: "smtp" });
    expect(orgSendMock).not.toHaveBeenCalled();
    expect(enviarPelaPlataforma).toHaveBeenCalledOnce();
  });

  it("conta ilegível: recusa sem chamar transporte nenhum", async () => {
    const contaTorta = { ...linhaDaContaOrg(), api_key_tag: bufToBytea(Buffer.from("00")) };
    const resultado = await enviarEmailDaOrganizacao(adminFake({ conta: contaTorta }), "org-1", PEDIDO);
    expect(resultado).toEqual({ ok: false, error: "conta_de_email_indisponivel", via: "resend" });
    expect(orgSendMock).not.toHaveBeenCalled();
    expect(enviarPelaPlataforma).not.toHaveBeenCalled();
  });

  it("falha do transporte da org vira erro com o vocabulário do roteador", async () => {
    orgSendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "validation_error", message: "domain is not verified" },
    });
    const resultado = await enviarEmailDaOrganizacao(adminFake({ conta: linhaDaContaOrg() }), "org-1", PEDIDO);
    expect(resultado.ok).toBe(false);
    if (!resultado.ok) {
      expect(resultado.error).toBe("dominio_nao_verificado");
      expect(resultado.via).toBe("resend");
    }
  });
});

describe("remetenteDaOrganizacao", () => {
  it("lê nome e responder-para do settings da organização", async () => {
    const remetente = await remetenteDaOrganizacao(
      adminFake({ settings: { branding: { email_from_name: "Equipe Vendas", email_reply_to: "vendas@empresa.com.br" } } }),
      "org-1",
    );
    expect(remetente).toEqual({ fromName: "Equipe Vendas", replyTo: "vendas@empresa.com.br" });
  });

  it("sem configuração devolve o vazio", async () => {
    const remetente = await remetenteDaOrganizacao(adminFake({}), "org-1");
    expect(remetente).toEqual({ fromName: null, replyTo: null });
  });

  it("leitura falhando degrada para o vazio, sem lançar", async () => {
    const remetente = await remetenteDaOrganizacao(
      adminFake({ falhaNaOrg: { code: "XX", message: "banco fora" } }),
      "org-1",
    );
    expect(remetente).toEqual({ fromName: null, replyTo: null });
  });
});
