import { beforeEach, describe, expect, it, vi } from "vitest";

import { limparCacheDoNumeroInterno } from "@/lib/escalacao/numero-interno-de-aviso";
import { iniciarAbordagemIndicado } from "./iniciar-abordagem-indicado";

/**
 * Ferramenta `iniciar_abordagem_indicado` — o turno que abre a abordagem ao
 * decisor. Cada caso roda a ferramenta de verdade, com o enqueue real
 * (`enfileirarItemFilaB2B`) e o banco/canal dublados. O que estes testes
 * provam:
 *
 *  1. o item nasce com `origin = 'contato_indicado'`, o MESMO lead/campanha/
 *     site do original e a base legal com quem indicou + data + conversa;
 *  2. as 5 guardas fail-closed recusam sem criar nada;
 *  3. o telefone inválido vira erro de ensino ao modelo, não exceção.
 */

const h = vi.hoisted(() => ({
  /** Resposta do canal na checagem de WhatsApp (null = "não deu para saber"). */
  temConta: null as boolean | null,
  /** Item de fila mais recente da conversa (null = sem item → caminho sem item). */
  itemOriginal: null as Record<string, unknown> | null,
  /** Item ativo do indicado (guarda 4). */
  itemAtivoDoIndicado: null as { id: string } | null,
  /** Dedupe do enqueue (segunda camada). */
  ativoNoEnqueue: false,
  /** `config.agent_id` da campanha (null = sem agente configurado). */
  agenteDaCampanha: "agent-campanha" as string | null,
  /** Telefone que a checagem da ingestão lê no pool. */
  telefoneDoContato: "+5541998887777" as string | null,
  /** INSERTs na fila: valores, na ordem das colunas do INSERT. */
  insertsNaFila: [] as unknown[][],
  /** INSERTs na base legal: valores. */
  insertsBaseLegal: [] as unknown[][],
  /** Updates em contatos_indicados: patch. */
  updatesIndicacao: [] as Record<string, unknown>[],
  /** Updates em contacts (carimbo da base legal no indicado). */
  updatesContato: [] as Record<string, unknown>[],
  /** RPCs chamadas: nome + args. */
  rpcs: [] as Array<{ fn: string; args: Record<string, unknown> }>,
}));

/** O canal é pedido pela porta do seam (`@/lib/channels`), nunca pelo nome do provider. */
vi.mock("@/lib/channels", () => ({
  provedoresQueConferemNumero: () => ["canal-pareado"],
  getAdapter: () => ({
    numeroTemConta: vi.fn(async () => h.temConta),
  }),
  resolveSessionRef: (c: { ref: string }) => c.ref,
}));

const TELEFONES: Record<string, { phone_number: string; name: string; display_name: string | null }> = {
  "contato-remetente": { phone_number: "+5541991112222", name: "Maria da Cross", display_name: null },
  "contato-lead": { phone_number: "+554133330000", name: "Cross Experience", display_name: null },
};

function itemOriginalPadrao(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lead_id: "lead-1",
    contact_id: "contato-remetente",
    tenant_id: 2,
    campaign_id: "camp-1",
    channel_session_id: "chan-1",
    site_url: "https://app.seunegociofralib.site/sites/2/cross-experience/",
    ...overrides,
  };
}

function fakeAdmin(): unknown {
  const consulta = (tabela: string, filtros: Record<string, unknown> = {}) => {
    const q: Record<string, unknown> = {
      eq: (coluna: string, valor: unknown) => {
        filtros[coluna] = valor;
        return q;
      },
      async maybeSingle() {
        if (tabela === "contacts") {
          const c = TELEFONES[filtros.id as string];
          return { data: c ?? null, error: null };
        }
        // config_aviso_de_caso / config_aviso_de_agendamento: org sem aviso
        // interno configurado (guarda 3 só vê o telefone do dono).
        return { data: null, error: null };
      },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(ok({ data: [], error: null })),
    };
    return q;
  };
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      h.rpcs.push({ fn, args });
      if (fn === "fn_upsert_wa_contact") return { data: "contato-joao", error: null };
      if (fn === "fn_upsert_wa_conversation") return { data: "conversa-joao", error: null };
      return { data: null, error: null };
    },
    from(tabela: string) {
      if (tabela === "contatos_indicados") {
        return {
          update: (patch: Record<string, unknown>) => {
            h.updatesIndicacao.push(patch);
            return { eq: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
          },
        };
      }
      if (tabela === "contacts") {
        return {
          select: () => consulta(tabela),
          update: (patch: Record<string, unknown>) => {
            h.updatesContato.push(patch);
            return { eq: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
          },
        };
      }
      return { select: () => consulta(tabela) };
    },
  };
}

function fakePool(): unknown {
  const queryPool = vi.fn(async (sql: string, _values?: unknown[]) => {
    const s = String(sql);
    // Resolução da origem pelo item (conversa ou contato do turno).
    if (s.includes("(conversation_id = $2 OR contact_id = $3)")) {
      return { rows: h.itemOriginal ? [h.itemOriginal] : [] };
    }
    // Guarda 4 — item ativo do indicado (JOIN com o telefone do contato).
    if (s.includes("JOIN public.contacts")) {
      return { rows: h.itemAtivoDoIndicado ? [h.itemAtivoDoIndicado] : [] };
    }
    // Caminho sem item: lead por contato.
    if (s.includes("FROM public.crm_leads")) {
      return { rows: [{ id: "lead-1", contact_id: "contato-remetente" }] };
    }
    // Caminho sem item: campanha B2B rodando da org.
    if (s.includes("status = 'running'")) {
      return { rows: [{ id: "camp-2" }] };
    }
    // Caminho sem item: fonte de fila da org (sessão + tenant).
    if (s.includes("fila_b2b_channel_session_id")) {
      return { rows: [{ fila_b2b_channel_session_id: "chan-1", fila_b2b_tenant_id: 2 }] };
    }
    // A sessão do canal, carregada pela porta do seam (`consultaPelaConexao`).
    if (s.includes("from channel_sessions")) {
      return { rows: [{ id: "chan-1", provider: "canal-pareado", ref: "sessao-1" }] };
    }
    // A checagem da ingestão (H2O, Parte 4) lê o telefone no pool.
    if (s.includes("FROM public.contacts")) {
      return { rows: h.telefoneDoContato ? [{ phone_number: h.telefoneDoContato }] : [] };
    }
    // O agente da campanha (conserto multi-tenant): lido na ingestão.
    if (s.includes("config->>'agent_id'")) {
      return { rows: h.agenteDaCampanha ? [{ agent_id: h.agenteDaCampanha }] : [] };
    }
    throw new Error(`SQL de pool não previsto no dublê: ${s.slice(0, 90)}`);
  });
  const queryTx = vi.fn(async (sql: string, values?: unknown[]) => {
    const s = String(sql);
    if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
    if (s.includes("prospecting_legal_bases")) {
      h.insertsBaseLegal.push(values ?? []);
      return { rows: [{ id: "lb-1", revoked_at: null }] };
    }
    if (s.includes("SELECT id FROM public.prospecting_queue_items")) {
      return { rows: h.ativoNoEnqueue ? [{ id: "q-existente" }] : [] };
    }
    if (s.includes("INSERT INTO public.prospecting_queue_items")) {
      h.insertsNaFila.push(values ?? []);
      return { rows: [{ id: "q-novo" }] };
    }
    if (s.includes("prospecting_queue_events")) return { rows: [] };
    throw new Error(`SQL transacional não previsto no dublê: ${s.slice(0, 90)}`);
  });
  return { query: queryPool, connect: async () => ({ query: queryTx, release: () => {} }) };
}

function deps(overrides: Record<string, unknown> = {}) {
  return {
    pool: fakePool() as never,
    admin: fakeAdmin() as never,
    organizationId: "org-1",
    remetenteContactId: "contato-remetente",
    conversationId: "conv-origem",
    requestId: "req-1",
    ...overrides,
  };
}

beforeEach(() => {
  limparCacheDoNumeroInterno();
  h.temConta = null;
  h.itemOriginal = itemOriginalPadrao();
  h.itemAtivoDoIndicado = null;
  h.ativoNoEnqueue = false;
  h.agenteDaCampanha = "agent-campanha";
  h.telefoneDoContato = "+5541998887777";
  h.insertsNaFila = [];
  h.insertsBaseLegal = [];
  h.updatesIndicacao = [];
  h.updatesContato = [];
  h.rpcs = [];
});

describe("iniciar_abordagem_indicado", () => {
  it("8. telefone do cartão → item na fila com origin contato_indicado, mesmo lead/site, base legal com quem indicou", async () => {
    const res = await iniciarAbordagemIndicado(deps(), {
      telefone: "+5541998887777",
      nome: "João Cx",
      mensagem_origem_id: "mensagem-1",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.queue_item_id).toBe("q-novo");
    expect(res.contato_id).toBe("contato-joao");
    expect(res.conversation_id).toBe("conversa-joao");
    expect(res.next_send_at).toBeNull();

    // Contato + conversa do João criados (o upsert reencontraria se o webhook já criou).
    expect(h.rpcs).toContainEqual({
      fn: "fn_upsert_wa_contact",
      args: expect.objectContaining({ p_phone: "+5541998887777", p_notify: "João Cx" }),
    });
    expect(h.rpcs).toContainEqual({
      fn: "fn_upsert_wa_conversation",
      args: expect.objectContaining({ p_contact: "contato-joao", p_session: "chan-1" }),
    });

    // O item: mesmo lead/campanha/site do original, origem nova, chave determinística.
    expect(h.insertsNaFila).toHaveLength(1);
    const item = h.insertsNaFila[0]!;
    expect(item[2]).toBe("lead-1"); // lead_id
    expect(item[3]).toBe("contato_indicado"); // origin
    expect(item[7]).toBe("camp-1"); // campaign_id
    expect(item[8]).toBe("chan-1"); // channel_session_id
    expect(item[10]).toBe("contato-joao"); // contact_id
    expect(item[11]).toBe("conversa-joao"); // conversation_id
    expect(item[12]).toBe("https://app.seunegociofralib.site/sites/2/cross-experience/"); // site_url
    expect(item[14]).toBe("indicacao:2:lead-1:+5541998887777"); // idempotency_key
    const indicacao = JSON.parse(item[16] as string) as Record<string, unknown>;
    expect(indicacao).toEqual({
      indicado_por_nome: "Maria da Cross",
      nome_indicado: "João Cx",
      indicado_por_contact_id: "contato-remetente",
      conversa_origem_id: "conv-origem",
      mensagem_origem_id: "mensagem-1",
    });

    // A base legal: legítimo interesse, com quem indicou + data + conversa.
    expect(h.insertsBaseLegal).toHaveLength(1);
    const base = h.insertsBaseLegal[0]!;
    expect(base[3]).toBe("contato_indicado");
    expect(base[4]).toContain("Maria da Cross");
    expect(base[4]).toContain("conv-origem");

    // A base legal carimbada no contato do indicado (a guarda do tick lê daí).
    expect(h.updatesContato).toHaveLength(1);
    const consent = h.updatesContato[0]!.consent as Record<string, { ref: string }>;
    expect(consent.legitimate_interest!.ref).toContain("Maria da Cross");

    // A indicação virou em_andamento com o item.
    expect(h.updatesIndicacao).toHaveLength(1);
    expect(h.updatesIndicacao[0]).toEqual(
      expect.objectContaining({ status: "em_andamento", queue_item_id: "q-novo" }),
    );
  });

  it("8c. número digitado sem DDI e sem o nono dígito → normaliza para +55 com o 9 (caso Inbox Vidros 14/12)", async () => {
    const res = await iniciarAbordagemIndicado(deps(), {
      telefone: "41 8744 8929",
      nome: "Lucas",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(h.rpcs).toContainEqual({
      fn: "fn_upsert_wa_contact",
      args: expect.objectContaining({ p_phone: "+5541987448929", p_notify: "Lucas" }),
    });
    const item = h.insertsNaFila[0]!;
    expect(item[14]).toBe("indicacao:2:lead-1:+5541987448929");
  });

  it("8b. sem item na conversa → resolve o lead por contato + campanha rodando", async () => {
    h.itemOriginal = null;
    const res = await iniciarAbordagemIndicado(deps(), {
      telefone: "+5541998887777",
      nome: "João Cx",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.queue_item_id).toBe("q-novo");
    const item = h.insertsNaFila[0]!;
    expect(item[2]).toBe("lead-1");
    expect(item[7]).toBe("camp-2");
    expect(item[12]).toBeNull(); // sem item original, não há site conhecido
  });

  it("9. telefone = telefone de quem passou → mesmo_numero_remetente; nada criado", async () => {
    const res = await iniciarAbordagemIndicado(deps(), { telefone: "+5541991112222" });
    expect(res).toEqual(
      expect.objectContaining({ ok: false, reason: "mesmo_numero_remetente" }),
    );
    expect(h.rpcs).toHaveLength(0);
    expect(h.insertsNaFila).toHaveLength(0);
    expect(h.updatesIndicacao).toHaveLength(0);
  });

  it("10. telefone = telefone do lead original → mesmo_numero_lead; nada criado", async () => {
    h.itemOriginal = itemOriginalPadrao({ contact_id: "contato-lead" });
    const res = await iniciarAbordagemIndicado(deps(), { telefone: "+554133330000" });
    expect(res).toEqual(expect.objectContaining({ ok: false, reason: "mesmo_numero_lead" }));
    expect(h.rpcs).toHaveLength(0);
    expect(h.insertsNaFila).toHaveLength(0);
  });

  it("11. telefone = telefone do dono → numero_interno; nada criado", async () => {
    const res = await iniciarAbordagemIndicado(deps(), { telefone: "554192049684" });
    expect(res).toEqual(expect.objectContaining({ ok: false, reason: "numero_interno" }));
    expect(h.rpcs).toHaveLength(0);
    expect(h.insertsNaFila).toHaveLength(0);
  });

  it("12. número sem WhatsApp → sem_whatsapp; indicação recusada; nenhum item na fila", async () => {
    h.temConta = false;
    const res = await iniciarAbordagemIndicado(deps(), {
      telefone: "+5541998887777",
      nome: "João Cx",
      mensagem_origem_id: "mensagem-1",
    });
    expect(res).toEqual(expect.objectContaining({ ok: false, reason: "sem_whatsapp" }));
    expect(h.insertsNaFila).toHaveLength(0);
    expect(h.rpcs).toHaveLength(0);
    expect(h.updatesIndicacao).toHaveLength(1);
    expect(h.updatesIndicacao[0]).toEqual(
      expect.objectContaining({ status: "recusado", motivo_recusa: "sem_whatsapp" }),
    );
  });

  it("13. segunda chamada com item ainda pending → ja_em_abordagem com o item existente", async () => {
    h.itemAtivoDoIndicado = { id: "q-existente" };
    const res = await iniciarAbordagemIndicado(deps(), {
      telefone: "+5541998887777",
      nome: "João Cx",
    });
    expect(res).toEqual(
      expect.objectContaining({ ok: false, reason: "ja_em_abordagem", queue_item_id: "q-existente" }),
    );
    expect(h.insertsNaFila).toHaveLength(0);
    expect(h.rpcs).toHaveLength(0);
  });

  it("14. telefone inválido → erro de ensino ao modelo; nada criado", async () => {
    const res = await iniciarAbordagemIndicado(deps(), { telefone: "abc" });
    expect(res).toEqual(expect.objectContaining({ ok: false, reason: "telefone_invalido" }));
    expect(h.rpcs).toHaveLength(0);
    expect(h.insertsNaFila).toHaveLength(0);
  });
});
