import { beforeEach, describe, expect, it, vi } from "vitest";
import { processarItemFilaB2BNoTick } from "./fila-b2b-store";

/**
 * O TICK DO REWIRE — o que muda no envio (03/dez/2026).
 *
 * Cada caso roda `processarItemFilaB2BNoTick` de verdade, com o banco e o
 * canal dublados. O que estes testes provam:
 *
 *  1. o agente que envia sai da ORIGEM (hunter com `agent_id` do SDR gravado
 *     sai como B2B) e a conversa nasce grudada nele;
 *  2. falha do canal (`msg.status === 'failed'`, caso H2O) falha o ITEM —
 *     nunca é marcada `sent` nem avança a cadência;
 *  3. teto diário (`daily_limit` da campanha) adia o item para pending, sem
 *     falhar e sem enviar;
 *  4. pausa de lote (`completed` com `pause_until` no futuro) é respeitada;
 *  5. modelo indisponível adia o item 15 min — nunca cai para texto fixo;
 *  6. follow-up respondido é CANCELADO, não falho.
 *  7. a fila NUNCA desliga sozinha: com a fila vazia o tick só volta sem
 *     item — a única query que toca a campanha é a LEITURA da guarda de
 *     sessão na reserva (só reserva com a campanha `running`); nenhuma
 *     ESCRITA nela (só o botão do admin pausa).
 *  8. o agente do envio sai da CAMPANHA do item (site_gerado): o tenant 82
 *     sai com o SDR dele (17788e21), não com o do tenant 2; hunter continua
 *     com o B2B — a campanha não vale para ele.
 *  9. sem agente publicado na org, o item FALHA visível — não volta para a
 *     fila a cada 15 min (modelo indisponível continua adiando).
 *
 * Segunda-feira 10h SP: dentro da janela (08–19h seg–sáb).
 */
const AGORA = new Date("2026-12-07T13:00:00Z");
const SDR = "22222222-2222-4222-2222-222222222222";
const B2B = "b2b00000-0000-4000-a000-000000000001";

const mocks = vi.hoisted(() => ({
  item: null as Record<string, unknown> | null,
  batchActive: null as Record<string, unknown> | null,
  batchPaused: null as Record<string, unknown> | null,
  dailyLimit: 10,
  sentToday: 0,
  msgStatus: "sent" as string,
  msgErrorCode: null as string | null,
  abordagemOk: true,
  /** Motivo da falha da abordagem quando `abordagemOk` é false. */
  abordagemReason: "modelo_indisponivel" as string,
  /** `config.agent_id` da campanha (null = sem agente configurado). */
  agenteDaCampanha: null as string | null,
  abordagemTexto:
    "Olá! A Energia Solar é referência em Campina Grande. Posso mostrar como o site novo ajuda a fechar mais orçamentos?",
  /** Abordagem SDR gerada (anguloPatch presente) — sai em bolhas físicas. */
  abordagemSdr: false,
  /** Linha de `channel_knobs` do canal (null = sem linha → defaults de hoje). */
  knobsRow: null as Record<string, unknown> | null,
  /** `config.followup_days` da campanha (string, como vem do banco). */
  followupDays: "2",
  /** `crm_leads.external_id` do lead (vínculo FraLib da ponte). */
  crmLeadExternalId: null as string | null,
  /** `crm_leads.title` do lead (a empresa, para o brief do indicado). */
  tituloDoLead: null as string | null,
  /** Resposta do canal na checagem da ingestão (null = "não deu para saber"). */
  whatsappTemConta: null as boolean | null,
  /** Linha de `lead_state` do contato (null = sem linha → harness em `new`). */
  leadStateRow: null as Record<string, unknown> | null,
  /** `pipeline_ids` da versão publicada do agente que enviou. */
  funisDoAgente: ["pipe-1"] as string[] | null,
  /** Atividades gravadas na timeline (`crm_lead_activities`). */
  atividades: [] as Array<{ tabela: string; linha: Record<string, unknown> }>,
  /** Sessão do canal na fonte de fila (passo 1 do tick). */
  sessaoDaFonte: "chan-1" as string | null,
  /** O `recordSend` no `pacing_ledger` falha (best-effort não pode derrubar o tick). */
  ledgerFalha: false,
  /** Carimbo de pertencimento recusado (ai_opt_out): UPDATE casa 0 linhas. */
  carimboRecusado: false,
  conversation: {
    status: "open",
    last_inbound_at: null as string | null,
    last_outbound_at: null as string | null,
    assigned_to_user_id: null,
    bot_silenced_until: null,
  },
  /** toda query (pool e clients) registrada: [sql, values] */
  chamadas: [] as Array<{ sql: string; values?: unknown[] }>,
}));

vi.mock("@/app/api/v1/messages/_handler", () => ({
  sendMessageHandler: vi.fn(async () => ({
    id: "msg-1",
    status: mocks.msgStatus,
    error_code: mocks.msgErrorCode,
    error_message: mocks.msgErrorCode ? "número sem WhatsApp" : null,
    external_id: "wpp-1",
  })),
}));

vi.mock("./fila-b2b-abordagem", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    gerarAbordagemDaFila: vi.fn(async () =>
      mocks.abordagemOk
        ? {
            ok: true,
            texto: mocks.abordagemTexto,
            ...(mocks.abordagemSdr ? { anguloPatch: { estado: 0 } } : {}),
          }
        : { ok: false, reason: mocks.abordagemReason },
    ),
  };
});

const retornoAoFluxo = vi.hoisted(() => ({ chamadas: [] as unknown[][] }));
vi.mock("@/lib/followup/turn-bridge", () => ({
  createPgAdminClient: vi.fn(() => ({})),
  completeTurnForEnrollment: vi.fn(async (...args: unknown[]) => {
    retornoAoFluxo.chamadas.push(args);
  }),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => makeMockDb()),
}));

vi.mock("@/lib/atendimento/origem", () => ({
  readServiceBoundarySupabase: vi.fn(async () => null),
  assertServiceBoundarySupabase: vi.fn(async () => undefined),
}));

/** O canal é pedido pela porta do seam (`@/lib/channels`), nunca pelo nome do provider. */
vi.mock("@/lib/channels", () => ({
  provedoresQueConferemNumero: () => ["canal-pareado"],
  getAdapter: () => ({
    numeroTemConta: vi.fn(async () => mocks.whatsappTemConta),
  }),
  resolveSessionRef: (c: { ref: string }) => c.ref,
}));

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { gerarAbordagemDaFila } from "./fila-b2b-abordagem";

/** O mesmo dublê de `fila-b2b-guard.test.ts`: campanha rodando, contato ok, org ativa. */
function makeMockDb() {
  return {
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        insert: (row: Record<string, unknown>) => {
          mocks.atividades.push({ tabela: table, linha: row });
          return chain;
        },
        maybeSingle: async () => {
          if (table === "prospecting_campaigns")
            return { data: { status: "running" }, error: null };
          if (table === "contacts")
            return {
              data: {
                id: "contact-1",
                is_blocked: false,
                ai_opt_out: false,
                force_human: false,
                is_personal: false,
                tags: [],
                // Base legal válida para o hunter (o site é isento do veto):
                // consent de marketing concedido, senão a validação barra
                // todo item hunter com "Sem base legal (LGPD)".
                consent: { marketing: { granted_at: "2026-12-01T00:00:00Z" } },
                source: "whatsapp",
                is_anonymized: false,
              },
              error: null,
            };
          if (table === "conversations") return { data: mocks.conversation, error: null };
          if (table === "organizations")
            return {
              data: { id: "org-1", status: "active", suspended_at: null, redacted_at: null },
              error: null,
            };
          if (table === "webhook_sources") return { data: null, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => void) => {
          if (table === "tags") return Promise.resolve({ data: [], error: null }).then(resolve);
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    },
  } as never;
}

function itemBase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "q-1",
    organization_id: "org-1",
    tenant_id: 2,
    lead_id: "lead-1",
    origin: "hunter_b2b",
    finalidade: "abordagem_inicial",
    priority: 5,
    campaign_id: "camp-1",
    channel_session_id: "chan-1",
    agent_id: SDR, // gravado errado (os 240 hunter); o envio usa a ORIGEM
    contact_id: "contact-1",
    conversation_id: "conv-1",
    site_url: null,
    external_id: null,
    reference: "ref-1",
    attempts: 1,
    ...overrides,
  };
}

function batchAtivo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "batch-1",
    batch_number: 1,
    messages_in_batch: 1,
    target_batch_size: 3,
    pause_until: null,
    next_send_at: null,
    status: "active",
    ...overrides,
  };
}

function rotear(sql: string, values?: unknown[]): { rows: unknown[]; rowCount?: number } {
  mocks.chamadas.push({ sql, values });
  const s = String(sql);
  if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
  // Reserva do item (CTE com SKIP LOCKED)
  if (s.includes("FOR UPDATE OF q SKIP LOCKED")) return { rows: mocks.item ? [mocks.item] : [] };
  // Lote ativo
  if (s.includes("FROM public.prospecting_send_batches") && s.includes("status = 'active'"))
    return { rows: mocks.batchActive ? [mocks.batchActive] : [] };
  // Lote fechado em pausa
  if (s.includes("FROM public.prospecting_send_batches") && s.includes("status = 'completed'"))
    return { rows: mocks.batchPaused ? [mocks.batchPaused] : [] };
  // Último número de lote
  if (s.includes("ORDER BY batch_number DESC")) return { rows: [{ batch_number: 1 }] };
  if (s.includes("INSERT INTO public.prospecting_send_batches"))
    return { rows: [{ id: "batch-novo" }] };
  if (s.includes("UPDATE public.prospecting_send_batches")) return { rows: [] };
  // Recuperação de presos em reserved
  if (s.includes("status = 'reserved'") && s.includes("RETURNING id"))
    return { rows: [], rowCount: 0 };
  // Teto diário único por telefone: config+canal, depois a contagem.
  if (s.includes("config->>'daily_limit'"))
    return {
      rows: [
        {
          daily_limit: String(mocks.dailyLimit),
          channel_session_id: "chan-1",
          phone_number: "5511999991143",
          pareado_em: null,
        },
      ],
    };
  if (s.includes("AS total")) return { rows: [{ total: String(mocks.sentToday) }] };
  // Enqueue do follow-up (legal bases + dedupe + insert)
  if (s.includes("prospecting_legal_bases")) return { rows: [{ id: "lb-1", revoked_at: null }] };
  if (s.includes("SELECT id FROM public.prospecting_queue_items")) return { rows: [] };
  if (s.includes("INSERT INTO public.prospecting_queue_items"))
    return { rows: [{ id: "q-followup" }] };
  if (s.includes("FROM public.messages")) return { rows: [{ body: "Olá! Primeira mensagem." }] };
  // Fonte de fila da org (passo 1 do tick) e da ponte (tenant do vínculo).
  if (s.includes("fila_b2b_channel_session_id"))
    return {
      rows: mocks.sessaoDaFonte ? [{ fila_b2b_channel_session_id: mocks.sessaoDaFonte }] : [],
    };
  if (s.includes("fila_b2b_tenant_id")) return { rows: [{ fila_b2b_tenant_id: 2 }] };
  // Knobs do canal (tick) — linha ou defaults.
  if (s.includes("FROM public.channel_knobs"))
    return { rows: mocks.knobsRow ? [mocks.knobsRow] : [] };
  // Follow-up em dias (knob da campanha).
  if (s.includes("config->>'followup_days'"))
    return { rows: [{ followup_days: mocks.followupDays }] };
  // O agente da campanha (conserto multi-tenant): lido na ingestão e no envio.
  if (s.includes("FROM public.prospecting_campaigns"))
    return {
      rows: mocks.agenteDaCampanha ? [{ config: { agent_id: mocks.agenteDaCampanha } }] : [],
    };
  // Kanban automático, parte C (item 2): o harness do contato.
  if (s.includes("from lead_state where organization_id"))
    return { rows: mocks.leadStateRow ? [mocks.leadStateRow] : [] };
  if (s.includes("insert into lead_state"))
    return {
      rows: [
        {
          id: "ls-1",
          organization_id: "org-1",
          contact_id: "contact-1",
          stage: "contacted",
          qualification: {},
          next_action: null,
          next_action_seq: 0,
          updated_at: new Date(),
        },
      ],
    };
  // Kanban automático, parte C (item 2): os funis da versão publicada.
  if (s.includes("FROM ai_agents"))
    return { rows: mocks.funisDoAgente ? [{ pipeline_ids: mocks.funisDoAgente }] : [] };
  // Vínculo FraLib da ponte: external_id do lead do CRM.
  if (s.includes("FROM public.crm_leads"))
    return {
      rows:
        mocks.crmLeadExternalId || mocks.tituloDoLead
          ? [{ external_id: mocks.crmLeadExternalId, title: mocks.tituloDoLead }]
          : [],
    };
  // Nome do contato indicado (comporIndicacaoParaBrief, no tick do indicado).
  if (s.includes("FROM public.contacts") && s.includes("display_name"))
    return { rows: [{ name: "João Cx", display_name: null }] };
  // Checagem da ingestão (H2O, Parte 4): telefone do contato.
  if (s.includes("FROM public.contacts") && s.includes("phone_number"))
    return { rows: [{ phone_number: "556635319833" }] };
  // A sessão do canal, carregada pela porta do seam (`consultaPelaConexao`)
  // quando o tick enfileira o follow-up.
  if (s.includes("from channel_sessions") && s.includes("provider = any"))
    return { rows: [{ id: "chan-1", provider: "canal-pareado", ref: "sessao-1" }] };
  if (s.includes("prospecting_queue_events")) return { rows: [] };
  // Carimbo de pertencimento antes do envio (conserto 15/dez).
  if (s.includes("UPDATE public.contacts") && s.includes("ai_authorized_at"))
    return { rows: mocks.carimboRecusado ? [] : [{ id: "contact-1" }] };
  // O livro do número: o tick contabiliza o envio aceito (fila única, item 2).
  if (s.includes("into pacing_ledger")) {
    if (mocks.ledgerFalha) throw new Error("pacing_ledger fora do ar");
    return { rows: [] };
  }
  // Dedup estendido (fila única, item 3): enrollment vivo no fluxo?
  // Sem enrollment vivo nestes testes — o follow-up da fila é agendado.
  if (s.includes("FROM public.followup_enrollments")) return { rows: [] };
  // UPDATEs de status / next_send_at / sticky
  if (
    s.includes("UPDATE public.prospecting_queue_items") ||
    s.includes("UPDATE public.conversations")
  )
    return { rows: [] };
  throw new Error(`SQL não previsto no dublê: ${s.slice(0, 90)}`);
}

function fakePool(): unknown {
  const query = vi.fn(async (sql: string, values?: unknown[]) => rotear(sql, values));
  const connect = vi.fn(async () => ({ query, release: () => {} }));
  return { query, connect };
}

function chamadasCom(fragmento: string): Array<{ sql: string; values?: unknown[] }> {
  return mocks.chamadas.filter((c) => c.sql.includes(fragmento));
}

beforeEach(() => {
  mocks.item = itemBase();
  mocks.batchActive = batchAtivo();
  mocks.batchPaused = null;
  mocks.dailyLimit = 10;
  mocks.sentToday = 0;
  mocks.msgStatus = "sent";
  mocks.msgErrorCode = null;
  mocks.abordagemOk = true;
  mocks.abordagemSdr = false;
  mocks.abordagemReason = "modelo_indisponivel";
  mocks.agenteDaCampanha = null;
  mocks.knobsRow = null;
  mocks.followupDays = "2";
  mocks.crmLeadExternalId = null;
  mocks.tituloDoLead = null;
  mocks.whatsappTemConta = null;
  mocks.leadStateRow = null;
  mocks.funisDoAgente = ["pipe-1"];
  mocks.atividades = [];
  mocks.sessaoDaFonte = "chan-1";
  mocks.ledgerFalha = false;
  mocks.carimboRecusado = false;
  mocks.conversation = {
    status: "open",
    last_inbound_at: null,
    last_outbound_at: null,
    assigned_to_user_id: null,
    bot_silenced_until: null,
  };
  mocks.chamadas = [];
  vi.mocked(sendMessageHandler).mockClear();
  vi.mocked(gerarAbordagemDaFila).mockClear();
  retornoAoFluxo.chamadas = [];
});

describe("processarItemFilaB2BNoTick — rewire", () => {
  it("envia com o agente da ORIGEM (hunter sai como B2B mesmo com SDR gravado) e agenda o follow-up", async () => {
    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const envio = vi.mocked(sendMessageHandler).mock.calls[0];
    expect(envio?.[1]).toMatchObject({ actor: { type: "ai_agent", id: B2B, role: "ai_operator" } });
    expect(envio?.[2]).toMatchObject({ conversation_id: "conv-1", body: mocks.abordagemTexto });
    // Carimbo de pertencimento antes do envio (conserto 15/dez): sem ele, a
    // resposta do lead caía em sem_autorizacao no canal compartilhado.
    const carimbo = chamadasCom("ai_authorized_at");
    expect(carimbo).toHaveLength(1);
    expect(carimbo[0]?.values?.[2]).toMatch(/^campanha:/);
    // A conversa nasce grudada no B2B (degrau de origem do turno).
    const sticky = chamadasCom("active_ai_agent_id");
    expect(sticky).toHaveLength(1);
    expect(sticky[0]?.values).toEqual(["conv-1", "org-1", B2B, "camp-1"]);
    // A cadência avançou (UPDATE no lote).
    expect(chamadasCom("UPDATE public.prospecting_send_batches")).toHaveLength(1);
    // O follow-up foi enfileirado (segundo INSERT na fila, com finalidade followup).
    const inserts = chamadasCom("INSERT INTO public.prospecting_queue_items");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.values?.[4]).toBe("followup");
  });

  it("abordagem SDR sai em bolhas físicas separadas, em ordem, idempotência só na 1ª", async () => {
    mocks.abordagemSdr = true;
    mocks.abordagemTexto =
      "Boa tarde, tudo bem? Sou o Gabriel. Gostaria de falar com o responsável.\n\nVi a Energia Solar no Google: nota 4,8, 132 avaliações. Mas não achei o site de vocês.\n\nÉ de propósito ou eu que não achei?";
    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);
    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const envios = vi.mocked(sendMessageHandler).mock.calls;
    // Máx. 2 bolhas no código: a 3ª parte junta na 2ª, nada some.
    expect(envios).toHaveLength(2);
    const corpos = envios.map((e) => (e[2] as { body: string }).body);
    expect(corpos[0]).toBe(
      "Boa tarde, tudo bem? Sou o Gabriel. Gostaria de falar com o responsável.",
    );
    expect(corpos[1]).toContain("Vi a Energia Solar no Google");
    expect(corpos[1]).toContain("É de propósito ou eu que não achei?");
    expect((envios[0]?.[1] as { internalMessageId?: string }).internalMessageId).toBe("q-1");
    expect((envios[1]?.[1] as { internalMessageId?: string }).internalMessageId).toBeUndefined();
  });

  it("carimbo recusado (ai_opt_out): não envia e o item falha como candidato", async () => {
    mocks.carimboRecusado = true;
    await expect(
      processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA),
    ).rejects.toThrow("A IA não pode atender este contato.");
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
  });

  it("sent × failed (H2O): o canal falhou, o item falha — não vira sent nem avança a cadência", async () => {
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "wpp_numero_sem_whatsapp";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "failed",
      reason: "wpp_numero_sem_whatsapp",
    });
    // O item foi marcado failed (com o motivo do canal)...
    const statusFailed = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "failed");
    expect(statusFailed.length).toBeGreaterThanOrEqual(1);
    // ...e NADA de sent: nenhum UPDATE de aceite, nenhum avanço de lote, nenhum follow-up.
    expect(chamadasCom("SET status = 'sent'")).toHaveLength(0);
    expect(chamadasCom("UPDATE public.prospecting_send_batches")).toHaveLength(0);
    expect(chamadasCom("INSERT INTO public.prospecting_queue_items")).toHaveLength(0);
    expect(chamadasCom("active_ai_agent_id")).toHaveLength(0);
  });

  it("teto diário atingido: o item volta para pending, sem enviar e sem falhar", async () => {
    mocks.sentToday = 10;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, queueItemId: "q-1", reason: "teto_diario_atingido" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const adiados = chamadasCom("attempts = greatest(attempts - 1, 0)");
    expect(adiados).toHaveLength(1);
    expect(new Date(String(adiados[0]?.values?.[2])).getTime()).toBeGreaterThan(AGORA.getTime());
  });

  it("pausa de lote: lote fechado com pause_until no futuro segura o envio", async () => {
    mocks.batchActive = null;
    const fimDaPausa = new Date(AGORA.getTime() + 10 * 60 * 1000);
    mocks.batchPaused = batchAtivo({
      id: "batch-0",
      messages_in_batch: 3,
      pause_until: fimDaPausa,
      status: "completed",
    });

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, queueItemId: "q-1", reason: "lote_em_pausa_anti_ban" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    expect(vi.mocked(gerarAbordagemDaFila)).not.toHaveBeenCalled();
    const adiados = chamadasCom("attempts = greatest(attempts - 1, 0)");
    expect(adiados).toHaveLength(1);
    expect(adiados[0]?.values?.[2]).toBe(fimDaPausa.toISOString());
  });

  it("modelo indisponível: o item volta para pending em 15 min — nunca texto fixo", async () => {
    mocks.abordagemOk = false;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, queueItemId: "q-1", reason: "modelo_indisponivel" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const adiados = chamadasCom("attempts = greatest(attempts - 1, 0)");
    expect(adiados).toHaveLength(1);
    const quando = new Date(String(adiados[0]?.values?.[2])).getTime();
    expect(quando).toBeGreaterThan(AGORA.getTime());
    expect(quando).toBeLessThanOrEqual(AGORA.getTime() + 30 * 60 * 1000);
  });

  it("site_gerado do tenant 82 sai com o agente da campanha, mesmo com o SDR do tenant 2 gravado", async () => {
    mocks.item = itemBase({
      origin: "site_gerado",
      tenant_id: 82,
      agent_id: SDR, // gravado antes do conserto; o envio usa a CAMPANHA
      site_url: "https://app.seunegociofralib.site/sites/82/demo/",
    });
    mocks.agenteDaCampanha = "17788e21-1f6c-43ad-90d3-d76db3a5f9db";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const envio = vi.mocked(sendMessageHandler).mock.calls[0];
    expect(envio?.[1]).toMatchObject({
      actor: { type: "ai_agent", id: "17788e21-1f6c-43ad-90d3-d76db3a5f9db", role: "ai_operator" },
    });
    // A conversa nasce grudada no agente do tenant 82.
    const sticky = chamadasCom("active_ai_agent_id");
    expect(sticky).toHaveLength(1);
    expect(sticky[0]?.values).toEqual([
      "conv-1",
      "org-1",
      "17788e21-1f6c-43ad-90d3-d76db3a5f9db",
      "camp-1",
    ]);
  });

  it("sem agente publicado na org: o item FALHA visível, não volta para a fila", async () => {
    mocks.abordagemOk = false;
    mocks.abordagemReason = "sem_agente_publicado";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "failed",
      reason: "sem_agente_publicado",
    });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const falhos = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "failed");
    expect(falhos.length).toBeGreaterThanOrEqual(1);
    expect(chamadasCom("attempts = greatest(attempts - 1, 0)")).toHaveLength(0);
  });

  it("follow-up respondido: o item é CANCELADO, não falho, e o tick não relança", async () => {
    mocks.item = itemBase({ finalidade: "followup" });
    mocks.conversation = {
      status: "open",
      last_inbound_at: "2026-12-08T10:00:00Z",
      last_outbound_at: "2026-12-07T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "cancelled",
      reason: "followup_respondido",
    });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const cancelados = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "cancelled");
    expect(cancelados.length).toBeGreaterThanOrEqual(1);
  });

  it("17. contato_indicado: o tick passa a indicação para gerarAbordagemDaFila e envia com o SDR", async () => {
    mocks.item = itemBase({
      origin: "contato_indicado",
      contact_id: "contact-joao",
      site_url: "https://app.seunegociofralib.site/sites/2/cross-experience/",
      indicacao: {
        indicado_por_nome: "Maria da Cross",
        indicado_por_contact_id: "contato-remetente",
        conversa_origem_id: "conv-origem",
        mensagem_origem_id: "mensagem-1",
      },
    });
    mocks.tituloDoLead = "Cross Experience";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const chamada = vi.mocked(gerarAbordagemDaFila).mock.calls[0]?.[1] as unknown as Record<
      string,
      unknown
    >;
    expect(chamada.indicacao).toEqual({
      indicado_por_nome: "Maria da Cross",
      empresa: "Cross Experience",
      nome_indicado: "João Cx",
    });
    // O envio sai com o SDR (sem agente na campanha, o mapa; com agente, a campanha).
    const envio = vi.mocked(sendMessageHandler).mock.calls[0];
    expect(envio?.[1]).toMatchObject({ actor: { type: "ai_agent", id: SDR, role: "ai_operator" } });
  });

  it("18. contato_indicado fora da janela (21h): não envia, item segue pending", async () => {
    mocks.item = itemBase({
      origin: "contato_indicado",
      indicacao: {
        indicado_por_nome: "Maria da Cross",
        indicado_por_contact_id: "contato-remetente",
        conversa_origem_id: "conv-origem",
        mensagem_origem_id: "mensagem-1",
      },
    });
    const foraDaJanela = new Date("2026-12-08T00:00:00Z"); // segunda 21h SP

    const res = await processarItemFilaB2BNoTick(
      fakePool() as never,
      "org-1",
      "req-1",
      foraDaJanela,
    );

    expect(res).toEqual({ processed: false, reason: "fora_da_janela_sao_paulo" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    expect(vi.mocked(gerarAbordagemDaFila)).not.toHaveBeenCalled();
  });
});

/**
 * O TICK LENDO OS KNOBS DO CANAL (dez/2026).
 *
 * Segunda-feira 10h SP (AGORA): dentro da janela default (8–19h), fora da
 * janela 11–18h do canal. Domingo 10h SP: fora por default, dentro quando
 * `prospeccaoDias` inclui o 0 — a lista decide, `allowSunday` nem entra.
 */
describe("processarItemFilaB2BNoTick — a fila nunca desliga sozinha", () => {
  it("fila vazia NÃO pausa (nem completa) a campanha: o tick só volta sem item", async () => {
    // Sem item elegível: a reserva volta vazia e o tick para por aí. A
    // reserva LÊ a campanha (o LEFT JOIN da guarda de sessão: só reserva
    // com a campanha `running` e a sessão WORKING) — e é a ÚNICA query que
    // toca `prospecting_campaigns` aqui. O que o tick NÃO pode é ESCREVER
    // nela: pausar ou completar a campanha com a fila vazia seria desligar
    // a fila sozinha, e só o botão do admin pausa. O auto-complete do
    // worker (campanha → completed com a fila vazia) é outra PR e não é
    // tocado aqui.
    mocks.item = null;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, reason: "sem_itens_elegiveis" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const toquesNaCampanha = chamadasCom("prospecting_campaigns");
    expect(toquesNaCampanha).toHaveLength(1);
    expect(toquesNaCampanha[0]?.sql).toContain("FOR UPDATE OF q SKIP LOCKED");
    expect(
      toquesNaCampanha.some((c) => c.sql.toLowerCase().includes("update prospecting_campaigns")),
    ).toBe(false);
  });
});

describe("processarItemFilaB2BNoTick — knobs do canal", () => {
  const knobsPadrao = {
    window_start_hour: 8,
    window_end_hour: 19,
    prospeccao_dias: [1, 2, 3, 4, 5, 6],
    allow_sunday: false,
    throttle_ms: 180000,
    jitter_max_ms: 60000,
  };

  it("janela do canal vence a constante: 10h fora de 11–18h não envia", async () => {
    mocks.knobsRow = { ...knobsPadrao, window_start_hour: 11, window_end_hour: 18 };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, reason: "fora_da_janela_sao_paulo" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
  });

  it("domingo: prospeccaoDias com 0 libera o envio mesmo com allow_sunday false", async () => {
    const domingo = new Date("2026-12-06T13:00:00Z"); // domingo 10h SP
    mocks.knobsRow = {
      ...knobsPadrao,
      prospeccao_dias: [0, 1, 2, 3, 4, 5, 6],
      allow_sunday: false,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", domingo);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    expect(vi.mocked(sendMessageHandler)).toHaveBeenCalledTimes(1);
  });

  it("domingo: prospeccaoDias sem 0 segura o envio (como hoje)", async () => {
    const domingo = new Date("2026-12-06T13:00:00Z");
    mocks.knobsRow = { ...knobsPadrao, prospeccao_dias: [1, 2, 3, 4, 5, 6], allow_sunday: false };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", domingo);

    expect(res).toEqual({ processed: false, reason: "fora_da_janela_sao_paulo" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
  });

  it("ritmo do canal: throttle 300s + jitter 0 → próximo envio ~307s depois", async () => {
    mocks.knobsRow = { ...knobsPadrao, throttle_ms: 300000, jitter_max_ms: 0 };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const lote = chamadasCom("UPDATE public.prospecting_send_batches");
    expect(lote).toHaveLength(1);
    const quando = new Date(String(lote[0]?.values?.[3])).getTime();
    // 300s + nudge anti-padrão (300 é múltiplo de 60 → +7s).
    expect(quando - AGORA.getTime()).toBeGreaterThanOrEqual(300 * 1000);
    expect(quando - AGORA.getTime()).toBeLessThanOrEqual(320 * 1000);
  });

  it("follow-up em dias é knob: followup_days=3 agenda 3 dias depois", async () => {
    mocks.followupDays = "3";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const inserts = chamadasCom("INSERT INTO public.prospecting_queue_items");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.values?.[4]).toBe("followup");
    const quando = new Date(String(inserts[0]?.values?.[15])).getTime();
    expect(quando).toBe(AGORA.getTime() + 3 * 86400 * 1000);
  });

  it("follow-up enviado → ponte f1 com rastro, sem derrubar o envio", async () => {
    mocks.item = itemBase({ finalidade: "followup", reference: "fralib_lead_42" });
    mocks.crmLeadExternalId = "fralib_lead_42";
    mocks.conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    // A ponte é fire-and-forget: espera o rastro assentar.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rastro = chamadasCom("INSERT INTO public.prospecting_queue_events").filter((c) =>
      JSON.stringify(c.values ?? []).includes("ponte_kanban"),
    );
    expect(rastro).toHaveLength(1);
    expect(rastro[0]?.values?.[2]).toBe("ponte_kanban_falhou");
  });
});

/**
 * O CIRCUITO DE RETORNO (H2O, Parte 5): o envio falhou porque o número não
 * tem WhatsApp — o item falha E a ponte avisa a FraLib (`sem_whatsapp`),
 * fire-and-forget com rastro, sem derrubar o tick. Só o motivo exato
 * `numero_sem_whatsapp` dispara a ponte; qualquer outra falha não.
 */
describe("processarItemFilaB2BNoTick — circuito de retorno (H2O, Parte 5)", () => {
  it("numero_sem_whatsapp → item failed E ponte sem_whatsapp com rastro", async () => {
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "numero_sem_whatsapp";
    mocks.crmLeadExternalId = "fralib_lead_42";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "failed",
      reason: "numero_sem_whatsapp",
    });
    // A ponte é fire-and-forget: espera o rastro assentar.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rastro = chamadasCom("INSERT INTO public.prospecting_queue_events").filter((c) =>
      JSON.stringify(c.values ?? []).includes("ponte_kanban"),
    );
    expect(rastro).toHaveLength(1);
    expect(rastro[0]?.values?.[2]).toBe("ponte_kanban_falhou");
    expect(JSON.stringify(rastro[0]?.values ?? [])).toContain("sem_whatsapp");
  });

  it("outra falha no canal → sem ponte: só numero_sem_whatsapp avisa a FraLib", async () => {
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "wpp_numero_sem_whatsapp";
    mocks.crmLeadExternalId = "fralib_lead_42";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "failed",
      reason: "wpp_numero_sem_whatsapp",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rastro = chamadasCom("INSERT INTO public.prospecting_queue_events").filter((c) =>
      JSON.stringify(c.values ?? []).includes("ponte_kanban"),
    );
    expect(rastro).toHaveLength(0);
  });
});

/**
 * KANBAN AUTOMÁTICO, PARTE C (itens 2 e 3).
 *
 * O envio com sucesso marca `contacted` no harness (determinístico, sem
 * modelo) e o espelho leva o card para Abordado D0; o follow-up enviado
 * deixa uma linha `followup_sent` na timeline do card. A falha do canal
 * NÃO marca nada: o card fica onde está e o item falha.
 *
 * O espelho em si (sync por hint, escopo por funil) é provado no teste do
 * módulo (`fila-b2b-kanban.test.ts`); aqui a régua é o TICK: o que ele chama
 * no sucesso, o que ele NÃO chama na falha, e o isolamento por tenant nas
 * queries que ele emite.
 */
describe("processarItemFilaB2BNoTick — kanban automático, parte C", () => {
  it("envio com sucesso marca contacted: upsert no harness + funis do agente lidos", async () => {
    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    // O harness avançou: o upsert grava `contacted` para o contato, na org
    // do item — e em nenhuma outra.
    const upserts = chamadasCom("insert into lead_state");
    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.values?.[0]).toBe("org-1");
    expect(upserts[0]?.values?.[1]).toBe("contact-1");
    expect(upserts[0]?.values?.[2]).toBe("contacted");
    // O espelho recebeu escopo: os funis da versão publicada do agente.
    const funis = chamadasCom("FROM ai_agents");
    expect(funis).toHaveLength(1);
    expect(funis[0]?.values).toEqual(["org-1", B2B]);
    // A abordagem NÃO registra follow-up no card (não é follow-up).
    expect(
      mocks.atividades.filter((a) => (a.linha as { type?: string }).type === "followup_sent"),
    ).toHaveLength(0);
  });

  it("lead já em qualifying: o envio sai, o harness NÃO regride nem regrava", async () => {
    mocks.leadStateRow = { stage: "qualifying", contact_id: "contact-1" };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    // Transição inválida (qualifying → contacted) é "já avançado", não
    // erro: nenhum upsert, nenhum espelho, nenhum throw.
    expect(chamadasCom("insert into lead_state")).toHaveLength(0);
    expect(chamadasCom("FROM ai_agents")).toHaveLength(0);
  });

  it("lead já em contacted: o envio sai, sem transição no histórico e sem espelho", async () => {
    mocks.leadStateRow = { stage: "contacted", contact_id: "contact-1" };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    // No-op idempotente do `applyLeadStateUpdate`: ele ainda reescreve a
    // linha com os mesmos valores (comportamento pré-existente), mas NÃO
    // grava transição no histórico e NÃO chama o espelho.
    expect(chamadasCom("insert into lead_state_transitions")).toHaveLength(0);
    expect(chamadasCom("FROM ai_agents")).toHaveLength(0);
  });

  it("falha do canal: NADA de kanban — nem harness, nem funis, nem atividade", async () => {
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "wpp_numero_sem_whatsapp";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: true,
      queueItemId: "q-1",
      status: "failed",
      reason: "wpp_numero_sem_whatsapp",
    });
    expect(chamadasCom("insert into lead_state")).toHaveLength(0);
    expect(chamadasCom("FROM ai_agents")).toHaveLength(0);
    expect(mocks.atividades).toHaveLength(0);
  });

  it("follow-up enviado: marca contacted (no-op, já estava) E registra followup_sent no card", async () => {
    mocks.item = itemBase({ finalidade: "followup", reference: "fralib_lead_42" });
    mocks.leadStateRow = { stage: "contacted", contact_id: "contact-1" };
    mocks.crmLeadExternalId = "fralib_lead_42";
    mocks.conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    // O harness já estava em contacted: nenhuma transição no histórico, nenhum
    // espelho — e mesmo assim o evento do follow-up é registrado no card.
    expect(chamadasCom("insert into lead_state_transitions")).toHaveLength(0);
    expect(chamadasCom("FROM ai_agents")).toHaveLength(0);
    const enviadas = mocks.atividades.filter(
      (a) => (a.linha as { type?: string }).type === "followup_sent",
    );
    expect(enviadas).toHaveLength(1);
    expect(enviadas[0]?.tabela).toBe("crm_lead_activities");
    expect(enviadas[0]?.linha).toMatchObject({
      organization_id: "org-1",
      lead_id: "lead-1",
      source_module: "fila-b2b",
    });
  });

  it("isolamento por tenant: nenhuma query do kanban sai sem a org do item", async () => {
    await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    const doKanban = [...chamadasCom("insert into lead_state"), ...chamadasCom("FROM ai_agents")];
    expect(doKanban.length).toBeGreaterThan(0);
    for (const c of doKanban) {
      expect(c.values?.[0]).toBe("org-1");
    }
  });
});

/**
 * PACING_LEDGER (fila única, item 2): o envio aceito da fila passa a contar
 * no livro do número — antes 30 envios/dia geravam 1 linha no ledger e os
 * tetos do agente/fluxo seguiam cegos à fila. Abordagem conta como
 * abordagem; follow-up conta com `abordagem: false` (não gasta o teto de
 * abordagem). Falha do ledger é best-effort e nunca derruba o envio.
 */
describe("processarItemFilaB2BNoTick — pacing_ledger", () => {
  it("abordagem enviada → 1 linha no pacing_ledger com abordagem=true", async () => {
    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const linhas = chamadasCom("into pacing_ledger");
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.values).toEqual(["org-1", "chan-1", AGORA, false, true]);
  });

  it("follow-up enviado → 1 linha no pacing_ledger com abordagem=false", async () => {
    mocks.item = itemBase({ finalidade: "followup" });
    mocks.conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    const linhas = chamadasCom("into pacing_ledger");
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.values).toEqual(["org-1", "chan-1", AGORA, false, false]);
  });

  it("ledger fora do ar → o envio sai mesmo assim (best-effort)", async () => {
    mocks.ledgerFalha = true;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    expect(chamadasCom("into pacing_ledger")).toHaveLength(1);
  });

  it("envio falhou no canal → nada no pacing_ledger (nada saiu)", async () => {
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "numero_sem_whatsapp";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res.status).toBe("failed");
    expect(chamadasCom("into pacing_ledger")).toHaveLength(0);
  });

  it("mensagem em fila no canal (queued) → nada no pacing_ledger", async () => {
    mocks.msgStatus = "queued";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({
      processed: false,
      queueItemId: "q-1",
      reason: "mensagem_em_fila_no_canal",
    });
    expect(chamadasCom("into pacing_ledger")).toHaveLength(0);
  });
});

/**
 * FILA ÚNICA: o item do fluxo (texto fixo legado + vínculo) sai pela fila
 * escrito pelo agente — o texto fixo nunca é enviado — e o desfecho volta
 * para a inscrição — sent avança,
 * deferred estaciona, skipped só na falha definitiva, e followup_respondido
 * NÃO chama o retorno (o inbound já move a inscrição).
 */
describe("processarItemFilaB2BNoTick — fila única (texto fixo legado ignorado)", () => {
  const itemDoFluxo = (overrides: Record<string, unknown> = {}) =>
    itemBase({
      origin: "site_gerado",
      finalidade: "followup",
      priority: 110,
      texto_fixo: "Oi! Conseguiu abrir a demonstração no celular?",
      followup_enrollment_id: "enr-1",
      followup_node_id: "msg-1",
      created_at: "2026-12-07T12:00:00Z",
      ...overrides,
    });

  it("ignora o texto fixo, chama o agente e devolve sent à inscrição", async () => {
    mocks.item = itemDoFluxo();
    // Inbound ANTIGO (antes do item nascer): o contato do fluxo de silêncio
    // falou um dia — isso não cancela o toque.
    mocks.conversation = {
      status: "open",
      last_inbound_at: "2026-12-01T13:00:00Z",
      last_outbound_at: "2026-12-01T14:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    expect(vi.mocked(gerarAbordagemDaFila)).toHaveBeenCalledTimes(1);
    const envio = vi.mocked(sendMessageHandler).mock.calls[0];
    expect(envio?.[2]).toMatchObject({ body: mocks.abordagemTexto });
    expect(envio?.[2]).not.toMatchObject({ body: "Oi! Conseguiu abrir a demonstração no celular?" });
    expect(retornoAoFluxo.chamadas).toHaveLength(1);
    expect(retornoAoFluxo.chamadas[0]?.[1]).toBe("org-1");
    expect(retornoAoFluxo.chamadas[0]?.[2]).toBe("enr-1");
    expect(retornoAoFluxo.chamadas[0]?.[3]).toBe("msg-1");
    expect(retornoAoFluxo.chamadas[0]?.[4]).toEqual({ kind: "sent" });
    // Item do fluxo nunca agenda follow-up automático da fila.
    expect(chamadasCom("INSERT INTO public.prospecting_queue_items")).toHaveLength(0);
  });

  it("follow-up do fluxo sai mesmo com o teto de novas batido (fora do teto)", async () => {
    mocks.item = itemDoFluxo();
    mocks.sentToday = 10;
    mocks.conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toMatchObject({ processed: true, status: "sent" });
    expect(vi.mocked(sendMessageHandler)).toHaveBeenCalled();
    expect(retornoAoFluxo.chamadas).toHaveLength(1);
    expect(retornoAoFluxo.chamadas[0]?.[4]).toMatchObject({ kind: "sent" });
  });

  it("falha definitiva no canal devolve skipped (cancela a cadência)", async () => {
    mocks.item = itemDoFluxo();
    mocks.msgStatus = "failed";
    mocks.msgErrorCode = "numero_sem_whatsapp";
    mocks.conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res.status).toBe("failed");
    expect(retornoAoFluxo.chamadas).toHaveLength(1);
    expect(retornoAoFluxo.chamadas[0]?.[4]).toEqual({
      kind: "skipped",
      reason: "numero_sem_whatsapp",
    });
  });

  it("respondeu DEPOIS do item nascer: cancela sem chamar o retorno", async () => {
    mocks.item = itemDoFluxo();
    mocks.conversation = {
      status: "open",
      last_inbound_at: "2026-12-07T12:30:00Z",
      last_outbound_at: "2026-12-05T13:00:00Z",
      assigned_to_user_id: null,
      bot_silenced_until: null,
    };

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toMatchObject({
      processed: true,
      status: "cancelled",
      reason: "followup_respondido",
    });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    expect(retornoAoFluxo.chamadas).toHaveLength(0);
  });
});
