import { describe, expect, it, vi } from "vitest";

// `contato-compartilhado.ts` importa o tipo `Admin` de `ingest.ts`, que puxa
// `@/lib/audit` (→ `supabase/server` → validação de env); o mock corta a
// cadeia sem tocar no que está sob teste. Mesma montagem de
// `ingest-celular.test.ts`.
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

import { salvarContatoCompartilhado } from "./contato-compartilhado";
import { dispatchWahaEvent, type WahaEnvelope, type WahaPayload } from "./ingest";

const ORG = "org-1";
const VCARD_JOAO =
  "BEGIN:VCARD\nVERSION:3.0\nFN:João Cx\nTEL;TYPE=CELL:+5541988887777\nEND:VCARD";

interface ContatoFalso {
  id: string;
  phone_number: string;
  display_name: string | null;
  source_metadata: Record<string, unknown>;
}

interface IndicacaoFalsa {
  id: string;
  organization_id: string;
  contato_id: string;
  indicado_por_contato_id: string;
  conversa_origem_id: string;
  mensagem_origem_id: string;
  telefone_passado: string;
  nome_passado: string | null;
  status: string;
}

interface Duplo {
  admin: unknown;
  contatos: ContatoFalso[];
  indicacoes: IndicacaoFalsa[];
  rpcs: Array<{ fn: string; args: Record<string, unknown> }>;
  /** Quando true, o upsert de contato falha (teste 7). */
  falharUpsert: boolean;
}

/**
 * Admin de mentira com o mínimo que o salvamento depende: a RPC de upsert
 * (com dedup por `wa_identity`, como a de verdade — mesmo número na mesma
 * org = mesmo contato, `display_name` antigo preservado) e as duas tabelas
 * que a função escreve (`contacts.source_metadata` e `contatos_indicados`,
 * esta com a unicidade por mensagem de origem).
 */
function bancoDeMentira(): Duplo {
  const contatos: ContatoFalso[] = [];
  const indicacoes: IndicacaoFalsa[] = [];
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const duplo: Duplo = { admin: null, contatos, indicacoes, rpcs, falharUpsert: false };

  const consultaDeContato = (filtros: Record<string, unknown> = {}) => {
    const q: Record<string, unknown> = {
      eq: (coluna: string, valor: unknown) => {
        filtros[coluna] = valor;
        return q;
      },
      async maybeSingle() {
        const achado = contatos.find(
          (c) => (filtros.id === undefined || c.id === filtros.id),
        );
        return { data: achado ? { source_metadata: achado.source_metadata } : null, error: null };
      },
      then: (ok: (v: unknown) => unknown) =>
        Promise.resolve(ok({ data: [], error: null })),
    };
    return q;
  };

  const atualizacaoDeContato = (patch: Record<string, unknown>) => {
    const filtros: Record<string, unknown> = {};
    const q: Record<string, unknown> = {
      eq: (coluna: string, valor: unknown) => {
        filtros[coluna] = valor;
        return q;
      },
      then: (ok: (v: unknown) => unknown) => {
        const achado = contatos.find((c) => c.id === filtros.id);
        if (achado && patch.source_metadata) {
          achado.source_metadata = patch.source_metadata as Record<string, unknown>;
        }
        return Promise.resolve(ok({ data: null, error: null }));
      },
    };
    return q;
  };

  const consultaDeIndicacao = (filtros: Record<string, unknown> = {}) => {
    const q: Record<string, unknown> = {
      eq: (coluna: string, valor: unknown) => {
        filtros[coluna] = valor;
        return q;
      },
      async maybeSingle() {
        const achado = indicacoes.find(
          (i) =>
            (filtros.organization_id === undefined || i.organization_id === filtros.organization_id) &&
            (filtros.mensagem_origem_id === undefined || i.mensagem_origem_id === filtros.mensagem_origem_id),
        );
        return { data: achado ? { id: achado.id } : null, error: null };
      },
    };
    return q;
  };

  const admin = {
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      if (fn === "fn_upsert_wa_contact") {
        if (duplo.falharUpsert) return { data: null, error: { message: "banco fora" } };
        const telefone = args.p_phone as string;
        const existente = contatos.find((c) => c.phone_number === telefone);
        if (existente) return { data: existente.id, error: null };
        const novo: ContatoFalso = {
          id: `contato-${contatos.length + 1}`,
          phone_number: telefone,
          display_name: (args.p_notify as string) || null,
          source_metadata: {},
        };
        contatos.push(novo);
        return { data: novo.id, error: null };
      }
      return { data: null, error: null };
    },
    from(tabela: string) {
      if (tabela === "contacts") {
        return {
          select: () => consultaDeContato(),
          update: (patch: Record<string, unknown>) => atualizacaoDeContato(patch),
        };
      }
      if (tabela === "contatos_indicados") {
        return {
          select: () => consultaDeIndicacao(),
          insert: (linha: Record<string, unknown>) => ({
            select: () => ({
              async single() {
                const duplicada = indicacoes.find(
                  (i) =>
                    i.organization_id === linha.organization_id &&
                    i.mensagem_origem_id === linha.mensagem_origem_id,
                );
                if (duplicada) {
                  return { data: null, error: { code: "23505", message: "duplicate key" } };
                }
                const nova: IndicacaoFalsa = {
                  id: `indicacao-${indicacoes.length + 1}`,
                  organization_id: linha.organization_id as string,
                  contato_id: linha.contato_id as string,
                  indicado_por_contato_id: linha.indicado_por_contato_id as string,
                  conversa_origem_id: linha.conversa_origem_id as string,
                  mensagem_origem_id: linha.mensagem_origem_id as string,
                  telefone_passado: linha.telefone_passado as string,
                  nome_passado: linha.nome_passado as string | null,
                  status: linha.status as string,
                };
                indicacoes.push(nova);
                return { data: { id: nova.id }, error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`tabela nao prevista no duble: ${tabela}`);
    },
  };
  duplo.admin = admin;
  return duplo;
}

function entrada(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: ORG,
    indicadoPorContactId: "contato-quem-passou",
    conversaOrigemId: "conversa-origem",
    mensagemOrigemId: "mensagem-1",
    body: VCARD_JOAO,
    requestId: "req-1",
    ...overrides,
  };
}

describe("salvarContatoCompartilhado", () => {
  it("1. cartão NOWEB → contato criado com o telefone do vCard + linha de indicação pendente", async () => {
    const d = bancoDeMentira();
    const salvo = await salvarContatoCompartilhado(d.admin as never, entrada());

    expect(salvo).not.toBeNull();
    expect(salvo?.telefone).toBe("+5541988887777");
    expect(salvo?.nome).toBe("João Cx");
    const contato = d.contatos[0]!;
    expect(contato.phone_number).toBe("+5541988887777");
    expect(contato.display_name).toBe("João Cx");
    expect(d.indicacoes).toHaveLength(1);
    const indicacao = d.indicacoes[0]!;
    expect(indicacao.status).toBe("pendente");
    expect(indicacao.contato_id).toBe(contato.id);
    expect(indicacao.indicado_por_contato_id).toBe("contato-quem-passou");
    expect(indicacao.conversa_origem_id).toBe("conversa-origem");
    expect(indicacao.mensagem_origem_id).toBe("mensagem-1");
    expect(indicacao.telefone_passado).toBe("+5541988887777");
    expect(indicacao.nome_passado).toBe("João Cx");
    // Procedência no contato (merge no nível superior).
    expect(
      (contato.source_metadata.indicado_por as Record<string, unknown>).contact_id,
    ).toBe("contato-quem-passou");
    expect(
      (contato.source_metadata.indicado_por as Record<string, unknown>).message_id,
    ).toBe("mensagem-1");
  });

  it("2. reentrega do mesmo evento → nenhuma segunda linha, nenhum segundo contato", async () => {
    const d = bancoDeMentira();
    const primeira = await salvarContatoCompartilhado(d.admin as never, entrada());
    const segunda = await salvarContatoCompartilhado(d.admin as never, entrada());
    expect(primeira).not.toBeNull();
    expect(segunda).not.toBeNull();
    expect(segunda?.contatoId).toBe(primeira?.contatoId);
    expect(segunda?.indicacaoId).toBe(primeira?.indicacaoId);
    expect(d.contatos).toHaveLength(1);
    expect(d.indicacoes).toHaveLength(1);
  });

  it("3. vCard sem telefone → nenhum contato, só o log; nada quebra", async () => {
    const d = bancoDeMentira();
    const salvo = await salvarContatoCompartilhado(
      d.admin as never,
      entrada({ body: "BEGIN:VCARD\nVERSION:3.0\nFN:João Cx\nEND:VCARD" }),
    );
    expect(salvo).toBeNull();
    expect(d.contatos).toHaveLength(0);
    expect(d.indicacoes).toHaveLength(0);
    expect(d.rpcs).toHaveLength(0);
  });

  it("4. vCard com fixo + celular → contato criado com o celular", async () => {
    const d = bancoDeMentira();
    const salvo = await salvarContatoCompartilhado(
      d.admin as never,
      entrada({
        body: "BEGIN:VCARD\nVERSION:3.0\nFN:João Cx\nTEL;TYPE=VOICE:+554133334444\nTEL;TYPE=CELL:+5541998887777\nEND:VCARD",
      }),
    );
    expect(salvo?.telefone).toBe("+5541998887777");
    expect(d.contatos).toHaveLength(1);
    expect(d.contatos[0]!.phone_number).toBe("+5541998887777");
  });

  it("5. telefone inválido no vCard → nenhum contato; nada quebrado", async () => {
    const d = bancoDeMentira();
    const salvo = await salvarContatoCompartilhado(
      d.admin as never,
      entrada({ body: "BEGIN:VCARD\nVERSION:3.0\nFN:João Cx\nTEL:abc\nEND:VCARD" }),
    );
    expect(salvo).toBeNull();
    expect(d.contatos).toHaveLength(0);
    expect(d.indicacoes).toHaveLength(0);
  });

  it("6. contato já existe com esse número → nenhum duplicado; display_name antigo preservado", async () => {
    const d = bancoDeMentira();
    d.contatos.push({
      id: "contato-existente",
      phone_number: "+5541988887777",
      display_name: "João da Cross",
      source_metadata: {},
    });
    const salvo = await salvarContatoCompartilhado(d.admin as never, entrada());
    expect(salvo?.contatoId).toBe("contato-existente");
    expect(d.contatos).toHaveLength(1);
    expect(d.contatos[0]!.display_name).toBe("João da Cross");
    expect(d.indicacoes).toHaveLength(1);
    expect(d.indicacoes[0]!.contato_id).toBe("contato-existente");
  });

  it("7. falha no salvamento → retorna null sem lançar (a ingestão segue)", async () => {
    const d = bancoDeMentira();
    d.falharUpsert = true;
    const salvo = await salvarContatoCompartilhado(d.admin as never, entrada());
    expect(salvo).toBeNull();
    expect(d.indicacoes).toHaveLength(0);
  });
});

/**
 * O CAMINHO DE PRODUÇÃO (webhook → ingestão → cartão salvo).
 *
 * O teste entra por `dispatchWahaEvent`, não pela função privada: o defeito
 * que este caso cobre é o ROTEAMENTO (o hook em `handleInbound`), e chamar
 * `salvarContatoCompartilhado` direto provaria a função e mentiria sobre ele.
 *
 * O admin aqui é um "universal nulo": toda leitura devolve vazio e todo
 * insert grava em memória — o suficiente para a ingestão e os efeitos
 * pós-entrada passarem sem fazer nada (nenhum opt-out, nenhuma campanha,
 * nenhum despacho), e para o hook salvar o cartão. As RPCs de upsert
 * devolvem ids fixos por função.
 */
interface LinhaMensagem {
  id: string;
  organization_id: string;
  type: string;
  body: string | null;
  [k: string]: unknown;
}

function bancoDeDispatch() {
  const messages: LinhaMensagem[] = [];
  const indicacoes: IndicacaoFalsa[] = [];
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const cadeia = (tabela: string, linhaInsert?: Record<string, unknown>) => {
    const q: Record<string, unknown> = {
      eq: () => q,
      in: () => q,
      is: () => q,
      neq: () => q,
      gte: () => q,
      lte: () => q,
      lt: () => q,
      gt: () => q,
      order: () => q,
      limit: () => q,
      select: () => q,
      insert: (linha: Record<string, unknown>) => cadeia(tabela, linha),
      update: () => q,
      delete: () => q,
      async maybeSingle() {
        if (tabela === "messages" && linhaInsert) {
          if (!messages.some((m) => m.id === "msg-1")) {
            messages.push({
              id: "msg-1",
              organization_id: linhaInsert.organization_id as string,
              type: linhaInsert.type as string,
              body: (linhaInsert.body as string | null) ?? null,
              ...linhaInsert,
            });
          }
          return { data: { id: "msg-1" }, error: null };
        }
        if (tabela === "contatos_indicados" && linhaInsert) {
          return { data: { id: "indicacao-1" }, error: null };
        }
        return { data: null, error: null };
      },
      async single() {
        if (tabela === "contatos_indicados" && linhaInsert) {
          const duplicada = indicacoes.find(
            (i) =>
              i.organization_id === linhaInsert.organization_id &&
              i.mensagem_origem_id === linhaInsert.mensagem_origem_id,
          );
          if (duplicada) return { data: null, error: { code: "23505", message: "duplicate key" } };
          const nova: IndicacaoFalsa = {
            id: `indicacao-${indicacoes.length + 1}`,
            organization_id: linhaInsert.organization_id as string,
            contato_id: linhaInsert.contato_id as string,
            indicado_por_contato_id: linhaInsert.indicado_por_contato_id as string,
            conversa_origem_id: linhaInsert.conversa_origem_id as string,
            mensagem_origem_id: linhaInsert.mensagem_origem_id as string,
            telefone_passado: linhaInsert.telefone_passado as string,
            nome_passado: linhaInsert.nome_passado as string | null,
            status: linhaInsert.status as string,
          };
          indicacoes.push(nova);
          return { data: { id: nova.id }, error: null };
        }
        if (tabela === "messages" && linhaInsert) {
          const nova: LinhaMensagem = {
            id: "msg-1",
            organization_id: linhaInsert.organization_id as string,
            type: linhaInsert.type as string,
            body: (linhaInsert.body as string | null) ?? null,
            ...linhaInsert,
          };
          messages.push(nova);
          return { data: { id: nova.id }, error: null };
        }
        return { data: null, error: null };
      },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(ok({ data: [], error: null })),
    };
    return q;
  };

  const admin = {
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      if (fn === "fn_upsert_wa_contact") {
        // Quem escreveu (telefone do chat) vs. o indicado (telefone do cartão).
        return {
          data: args.p_phone === "+5541988887777" ? "contato-joao" : "contato-remetente",
          error: null,
        };
      }
      if (fn === "fn_upsert_wa_conversation") return { data: "conversa-origem", error: null };
      return { data: null, error: null };
    },
    from(tabela: string) {
      return cadeia(tabela);
    },
  };
  return { admin, messages, indicacoes, rpcs };
}

describe("dispatchWahaEvent — cartão passado no webhook", () => {
  it(
    "1. cartão NOWEB pelo webhook → linha type='contact' com body = vCard + contato + indicação",
    async () => {
    const d = bancoDeDispatch();
    const payload = {
      id: "true_5541991112222@c.us_2A1B890FB8AA87730CBC",
      from: "5541991112222@c.us",
      fromMe: false,
      body: null,
      timestamp: 1_760_000_000,
      _data: {
        message: {
          contactMessage: { vcard: VCARD_JOAO, displayName: "João Cx" },
        },
      },
    } as unknown as WahaPayload;
    const envelope: WahaEnvelope = { event: "message.any", session: "default", payload };

    await dispatchWahaEvent(
      d.admin as never,
      { id: "sessao-1", organization_id: ORG } as never,
      envelope,
      "req-1",
    );

    // A linha do cartão existe, com o vCard cru no body.
    expect(d.messages).toHaveLength(1);
    expect(d.messages[0]?.type).toBe("contact");
    expect(d.messages[0]?.body).toBe(VCARD_JOAO);    // O contato do cartão foi criado a partir do telefone do vCard.
    const upsertDoIndicado = d.rpcs.find(
      (c) => c.fn === "fn_upsert_wa_contact" && c.args.p_phone === "+5541988887777",
    );
    expect(upsertDoIndicado).toBeDefined();
    expect(upsertDoIndicado?.args.p_notify).toBe("João Cx");
    // A linha de indicação registra quem passou, onde e em qual mensagem.
    expect(d.indicacoes).toHaveLength(1);
    expect(d.indicacoes[0]).toMatchObject({
      contato_id: "contato-joao",
      indicado_por_contato_id: "contato-remetente",
      conversa_origem_id: "conversa-origem",
      mensagem_origem_id: "msg-1",
      telefone_passado: "+5541988887777",
      status: "pendente",
    });
    },
    // O dispatch inteiro (ingestão + efeitos pós-entrada) numa máquina
    // lenta passa dos 15 s do default — o tempo é da máquina, não do teste.
    60_000,
  );
});
