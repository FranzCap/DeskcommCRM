import { beforeEach, describe, expect, it, vi } from "vitest";
import { enfileirarItemFilaB2B, type EnqueueFilaB2BInput } from "./fila-b2b-store";

/**
 * Dedupe por (organização, lead, campanha) no enqueue — lição do I9
 * duplicado.
 *
 * A chave de idempotência mudou de formato entre a entrega original
 * (`fralib-real-…`) e o reenvio (`2:site_gerado:…`), e o
 * `ON CONFLICT (idempotency_key)` não viu que era o mesmo lead na mesma
 * campanha — dois itens, dois envios. O enqueue agora barra o segundo
 * quando já existe item ATIVO (pending/reserved) para o mesmo lead+campaign,
 * qualquer que seja o formato da chave. `failed` e `sent` não barram: um
 * item falho pode ser reenfileirado depois do conserto, e um enviado pode
 * ganhar outra abordagem — esses seguem dedupando só pela chave.
 *
 * O pool é um dublê: cada SQL devolve linhas fixas, e o teste observa
 * quantos INSERTs na fila aconteceram.
 */

const h = vi.hoisted(() => ({
  ativoExistente: false,
  /** Contato do item ativo (null = o dedupe barra qualquer contato, como antes). */
  ativoContatoId: null as string | null,
  /** Base legal revogada (opt-out): o item nasce blocked_lgpd. */
  baseLegalRevogada: false,
  insertsNaFila: 0,
  insertsBaseLegal: 0,
  /** valores do último INSERT na fila (ordem das colunas do INSERT). */
  ultimoInsertFila: null as unknown[] | null,
  /** valores do último INSERT na base legal (org, tenant, lead, origin, reference). */
  ultimaBaseLegal: null as unknown[] | null,
  /** Resposta do canal na checagem da ingestão (null = "não deu para saber"). */
  temConta: null as boolean | null,
  chamadasNumeroTemConta: 0,
  /** `phone_number` do contato (null = sem telefone). */
  telefoneDoContato: "556635319833" as string | null,
  /** `config.agent_id` da campanha (null = sem agente configurado). */
  agenteDaCampanha: null as string | null,
  /** Card do lead no carimbo de identidade (null = sem card). */
  cardExternalId: null as string | null,
  cardFralibLeadId: null as string | null,
  carimbosIdentidade: null as unknown[] | null,
}));

/** O canal é pedido pela porta do seam (`@/lib/channels`), nunca pelo nome do provider. */
vi.mock("@/lib/channels", () => ({
  provedoresQueConferemNumero: () => ["canal-pareado"],
  getAdapter: () => ({
    numeroTemConta: vi.fn(async () => {
      h.chamadasNumeroTemConta += 1;
      return h.temConta;
    }),
  }),
  resolveSessionRef: (c: { ref: string }) => c.ref,
}));

function fakePool(): unknown {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    const s = String(sql);
    if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
    if (s.includes("prospecting_legal_bases")) {
      h.insertsBaseLegal += 1;
      h.ultimaBaseLegal = values ?? null;
      return { rows: [{ id: "lb-1", revoked_at: h.baseLegalRevogada ? "2026-12-05T00:00:00Z" : null }] };
    }
    if (s.includes("SELECT id FROM public.prospecting_queue_items")) {
      // Dedupe por (org, lead, campanha, contato): o ativo só barra o segundo
      // enqueue quando é o MESMO contato — outro indicado do mesmo lead passa.
      const contato = values?.[3] as string | null | undefined;
      const bloqueia =
        h.ativoExistente && (h.ativoContatoId === null || contato === h.ativoContatoId);
      return { rows: bloqueia ? [{ id: "q-existente" }] : [] };
    }
    if (s.includes("INSERT INTO public.prospecting_queue_items")) {
      h.insertsNaFila += 1;
      h.ultimoInsertFila = values ?? null;
      return { rows: [{ id: "q-novo" }] };
    }
    if (s.includes("UPDATE public.crm_leads")) {
      h.carimbosIdentidade = values ?? null;
      return { rows: [] };
    }
    if (s.includes("FROM public.crm_leads")) {
      return {
        rows: [{ external_id: h.cardExternalId, fralib_lead_id: h.cardFralibLeadId }],
      };
    }
    if (s.includes("prospecting_queue_events")) return { rows: [] };
    throw new Error(`SQL não previsto no dublê: ${s.slice(0, 80)}`);
  });
  // A checagem da ingestão (H2O, Parte 4) lê o telefone no pool, antes da transação.
  const queryPool = vi.fn(async (sql: string) => {
    if (String(sql).includes("UPDATE public.contacts")) {
      return { rows: [] };
    }
    if (String(sql).includes("FROM public.contacts")) {
      return {
        rows: h.telefoneDoContato
          ? [{ phone_number: h.telefoneDoContato, phone_whatsapp: "nao_sei" }]
          : [],
      };
    }
    // A sessão do canal, carregada pela porta do seam (`consultaPelaConexao`):
    // provider capaz de perguntar, com o ref que o adapter usa.
    if (String(sql).includes("from channel_sessions")) {
      return { rows: [{ id: "chan-1", provider: "canal-pareado", ref: "sessao-1" }] };
    }
    // O agente da campanha (conserto multi-tenant): lido na ingestão.
    if (String(sql).includes("prospecting_campaigns")) {
      return { rows: h.agenteDaCampanha ? [{ config: { agent_id: h.agenteDaCampanha } }] : [] };
    }
    throw new Error(`SQL de pool não previsto no dublê: ${String(sql).slice(0, 80)}`);
  });
  return { query: queryPool, connect: async () => ({ query, release: () => {} }) };
}

function entrada(overrides: Partial<EnqueueFilaB2BInput> = {}): EnqueueFilaB2BInput {
  return {
    organizationId: "org-1",
    tenantId: 2,
    leadId: "lead-1",
    origin: "site_gerado",
    reference: "ref-1",
    requestId: "req-1",
    campaignId: "camp-1",
    channelSessionId: "chan-1",
    agentId: "agent-1",
    contactId: "contact-1",
    conversationId: "conv-1",
    siteUrl: "https://app.seunegociofralib.site/sites/2/demo/",
    ...overrides,
  };
}

beforeEach(() => {
  h.ativoExistente = false;
  h.ativoContatoId = null;
  h.baseLegalRevogada = false;
  h.insertsNaFila = 0;
  h.insertsBaseLegal = 0;
  h.ultimoInsertFila = null;
  h.ultimaBaseLegal = null;
  h.temConta = null;
  h.chamadasNumeroTemConta = 0;
  h.telefoneDoContato = "556635319833";
  h.agenteDaCampanha = null;
  h.cardExternalId = null;
  h.cardFralibLeadId = null;
  h.carimbosIdentidade = null;
});

describe("enfileirarItemFilaB2B — dedupe por (org, lead, campanha)", () => {
  it("cria o item quando não há ativo para o mesmo lead+campaign", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());
    expect(res).toMatchObject({ created: true, queueItemId: "q-novo", legalBasisId: "lb-1" });
    expect(h.insertsNaFila).toBe(1);
  });

  it("não duplica quando já há item ativo, mesmo com outra finalidade (outra chave)", async () => {
    h.ativoExistente = true;
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ finalidade: "followup" }),
    );
    expect(res).toMatchObject({
      created: false,
      queueItemId: null,
      legalBasisId: "lb-1",
      reason: "duplicate_lead_campaign_active",
    });
    expect(h.insertsNaFila, "o segundo enqueue chegou a inserir na fila").toBe(0);
  });

  it("sem campanha, o dedupe por lead+campaign não se aplica", async () => {
    h.ativoExistente = true;
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ campaignId: null }));
    expect(res.created).toBe(true);
    expect(h.insertsNaFila).toBe(1);
  });
});

describe("enfileirarItemFilaB2B — rewire: o agente sai da origem, não do chamador", () => {
  // Ordem das colunas do INSERT: org, tenant, lead, origin, finalidade,
  // priority, status, campaign, channel, agent_id, contact, conversation,
  // site_url, legal_basis, idempotency_key, next_send_at.
  const AGENT_ID = 9;
  const FINALIDADE = 4;
  const NEXT_SEND_AT = 15;

  it("hunter com agent_id do SDR no input grava o B2B (o chamador não manda)", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ origin: "hunter_b2b", agentId: "22222222-2222-4222-2222-222222222222" }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("b2b00000-0000-4000-a000-000000000001");
  });

  it("site sem agent_id grava o SDR", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ agentId: null }));
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("22222222-2222-4222-2222-222222222222");
  });

  it("site com agente na campanha grava o agente da campanha (não o do mapa)", async () => {
    h.agenteDaCampanha = "17788e21-1f6c-43ad-90d3-d76db3a5f9db";
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("17788e21-1f6c-43ad-90d3-d76db3a5f9db");
  });

  it("site com agente da campanha e agentId divergente no input grava o da campanha (o chamador não manda)", async () => {
    h.agenteDaCampanha = "17788e21-1f6c-43ad-90d3-d76db3a5f9db";
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ agentId: "22222222-2222-4222-2222-222222222222" }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("17788e21-1f6c-43ad-90d3-d76db3a5f9db");
  });

  it("hunter com agente na campanha (SDR) grava o B2B (a campanha não vale para o hunter)", async () => {
    h.agenteDaCampanha = "22222222-2222-4222-2222-222222222222";
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ origin: "hunter_b2b", agentId: "22222222-2222-4222-2222-222222222222" }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("b2b00000-0000-4000-a000-000000000001");
  });

  it("follow-up grava finalidade e next_send_at", async () => {
    const quando = new Date("2026-12-09T13:00:00Z");
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ finalidade: "followup", nextSendAt: quando }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[FINALIDADE]).toBe("followup");
    expect(h.ultimoInsertFila?.[NEXT_SEND_AT]).toBe(quando.toISOString());
  });
});

describe("enfileirarItemFilaB2B — prioridade: follow-up passa primeiro (fila única, item 3)", () => {
  // Ordem das colunas do INSERT: org, tenant, lead, origin, finalidade,
  // priority, status, ...
  const PRIORITY = 5;

  it("follow-up site_gerado nasce com prioridade 110 (10 da origem + 100 do bônus)", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ finalidade: "followup" }));
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[PRIORITY]).toBe(110);
  });

  it("abordagem site_gerado continua com prioridade 10 (sem bônus)", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[PRIORITY]).toBe(10);
  });

  it("follow-up hunter_b2b nasce com prioridade 105 (5 da origem + 100 do bônus)", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ origin: "hunter_b2b", finalidade: "followup" }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[PRIORITY]).toBe(105);
  });
});

describe("enfileirarItemFilaB2B — contato_indicado", () => {
  // Ordem das colunas do INSERT: org, tenant, lead, origin, finalidade,
  // priority, status, campaign, channel, agent_id, contact, conversation,
  // site_url, legal_basis, idempotency_key, next_send_at, indicacao.
  const ORIGIN = 3;
  const STATUS = 6;
  const IDEMPOTENCY_KEY = 14;
  const INDICACAO = 16;

  function entradaIndicado(overrides: Partial<EnqueueFilaB2BInput> = {}): EnqueueFilaB2BInput {
    return entrada({
      tenantId: 82,
      origin: "contato_indicado",
      reference:
        "Indicado por Maria da Cross em 2026-12-05T11:33:00.000Z na conversa conv-origem — contato passado pela própria pessoa no WhatsApp",
      contactId: "contact-joao",
      conversationId: "conv-joao",
      indicacao: {
        indicado_por_nome: "Maria da Cross",
        indicado_por_contact_id: "contato-remetente",
        conversa_origem_id: "conv-origem",
        mensagem_origem_id: "mensagem-1",
      },
      idempotencyKey: "indicacao:82:lead-1:+5541998887777",
      ...overrides,
    });
  }

  it("15. contato_indicado de tenant 82 → aceito; base legal com a reference da indicação", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entradaIndicado());

    expect(res).toMatchObject({ created: true, queueItemId: "q-novo", legalBasisId: "lb-1" });
    expect(h.insertsBaseLegal).toBe(1);
    expect(h.insertsNaFila).toBe(1);
    expect(h.ultimoInsertFila?.[ORIGIN]).toBe("contato_indicado");
    expect(h.ultimoInsertFila?.[STATUS]).toBe("pending");
    expect(h.ultimoInsertFila?.[IDEMPOTENCY_KEY]).toBe("indicacao:82:lead-1:+5541998887777");
    expect(JSON.parse(h.ultimoInsertFila?.[INDICACAO] as string)).toEqual({
      indicado_por_nome: "Maria da Cross",
      indicado_por_contact_id: "contato-remetente",
      conversa_origem_id: "conv-origem",
      mensagem_origem_id: "mensagem-1",
    });
    // A base legal é legítimo interesse (o type é default da tabela) com a
    // reference da indicação — quem indicou + data + conversa.
    expect(h.ultimaBaseLegal?.[3]).toBe("contato_indicado");
    expect(h.ultimaBaseLegal?.[4]).toContain("Maria da Cross");
    expect(h.ultimaBaseLegal?.[4]).toContain("conv-origem");
  });

  it("16. item ativo do lead + indicado com outro contato → segundo item aceito; mesmo contato → recusado", async () => {
    h.ativoExistente = true;
    h.ativoContatoId = "contact-1";

    const outroContato = await enfileirarItemFilaB2B(fakePool() as never, entradaIndicado());
    expect(outroContato.created).toBe(true);
    expect(h.insertsNaFila).toBe(1);

    const mesmoContato = await enfileirarItemFilaB2B(
      fakePool() as never,
      entradaIndicado({ contactId: "contact-1" }),
    );
    expect(mesmoContato).toMatchObject({
      created: false,
      queueItemId: null,
      reason: "duplicate_lead_campaign_active",
    });
    expect(h.insertsNaFila, "o segundo enqueue do mesmo contato não insere").toBe(1);
  });

  it("19. contato_indicado com base legal revogada (opt-out) → item nasce blocked_lgpd", async () => {
    h.baseLegalRevogada = true;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entradaIndicado());

    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[ORIGIN]).toBe("contato_indicado");
    expect(h.ultimoInsertFila?.[STATUS]).toBe("blocked_lgpd");
  });
});

describe("enfileirarItemFilaB2B — checagem na ingestão (H2O, Parte 4)", () => {
  it("telefone sem WhatsApp → recusado sem_whatsapp, sem base legal e sem item", async () => {
    h.temConta = false;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());

    expect(res).toMatchObject({
      created: false,
      queueItemId: null,
      legalBasisId: null,
      reason: "sem_whatsapp",
    });
    expect(h.chamadasNumeroTemConta).toBe(1);
    expect(h.insertsBaseLegal, "a recusa é antes da transação: nada de base legal").toBe(0);
    expect(h.insertsNaFila).toBe(0);
  });

  it("telefone com WhatsApp → enfileira normal", async () => {
    h.temConta = true;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());

    expect(res.created).toBe(true);
    expect(h.insertsNaFila).toBe(1);
    expect(h.insertsBaseLegal).toBe(1);
  });

  it("consulta indisponível (null) → enfileira nao_sei, reserva só pega confirmado", async () => {
    h.temConta = null;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());

    expect(res.created).toBe(true);
    expect(h.insertsNaFila).toBe(1);
  });

  it("sem sessão do canal → nem pergunta, enfileira", async () => {
    h.temConta = false;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ channelSessionId: null }));

    expect(res.created).toBe(true);
    expect(h.chamadasNumeroTemConta).toBe(0);
  });

  it("sem contato → recusado sem_telefone, perdido definitivo", async () => {
    h.temConta = false;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ contactId: null }));

    expect(res).toMatchObject({ created: false, reason: "sem_telefone" });
    expect(h.chamadasNumeroTemConta).toBe(0);
    expect(h.insertsNaFila).toBe(0);
    expect(h.insertsBaseLegal).toBe(0);
  });

  it("contato sem telefone → recusado sem_telefone sem perguntar", async () => {
    h.temConta = false;
    h.telefoneDoContato = null;

    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());

    expect(res).toMatchObject({ created: false, reason: "sem_telefone" });
    expect(h.chamadasNumeroTemConta).toBe(0);
    expect(h.insertsNaFila).toBe(0);
  });
});

describe("enfileirarItemFilaB2B — identidade FraLib no nascimento (28/dez)", () => {
  const LEAD = "2f02a1ba-c1fe-4045-adc2-9df02d7207c0";

  it("fralibLeadId carimba external_id + fralib_lead_id no card", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ tenantId: 6, reference: "teste manual", fralibLeadId: LEAD }),
    );
    expect(res.created).toBe(true);
    expect(h.carimbosIdentidade).toEqual([
      "org-1",
      "lead-1",
      `fralib_lead_${LEAD}`,
      LEAD,
    ]);
  });

  it("reference canônica fralib_lead_<id> também carimba", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ tenantId: 6, reference: `fralib_lead_${LEAD}` }),
    );
    expect(res.created).toBe(true);
    expect(h.carimbosIdentidade?.[3]).toBe(LEAD);
  });

  it("reference e fralibLeadId divergentes recusam sem inserir", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({
        tenantId: 6,
        reference: `fralib_lead_${LEAD}`,
        fralibLeadId: "outro-lead",
      }),
    );
    expect(res).toMatchObject({
      created: false,
      reason: "identidade_lead_divergente",
    });
    expect(h.insertsNaFila).toBe(0);
  });

  it("card com identidade divergente recusa sem inserir", async () => {
    h.cardFralibLeadId = "outro-lead";
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ tenantId: 6, fralibLeadId: LEAD }),
    );
    expect(res).toMatchObject({
      created: false,
      reason: "identidade_lead_divergente",
    });
    expect(h.insertsNaFila).toBe(0);
    expect(h.carimbosIdentidade).toBeNull();
  });
});
