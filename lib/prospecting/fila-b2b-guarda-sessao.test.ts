import { beforeEach, describe, expect, it, vi } from "vitest";
import { processarItemFilaB2BNoTick } from "./fila-b2b-store";

/**
 * A GUARDA DE SESSÃO DA FILA B2B + O QUE NÃO QUEIMA LEAD (03/dez/2026).
 *
 * O defeito (veredito do coordenador, provado no código): com o WhatsApp
 * caído, o primeiro tick PAUSAVA a campanha e QUEIMAVA 1 item como failed no
 * mesmo tick — a fila nunca consultava `channel_sessions.status` e rodava
 * depois da pausa; e a sessão que caía no meio do envio marcava `sent` sem
 * nada sair, porque a fila só testava `msg.status === "failed"`.
 *
 * Cada caso roda `processarItemFilaB2BNoTick` de verdade, com o banco e o
 * canal dublados (o mesmo dublê de `fila-b2b-tick.test.ts`). O que estes
 * testes provam:
 *
 *  1. a reserva só acontece com a campanha `running` E a sessão `WORKING` —
 *     sessão caída ou campanha pausada não toca em nenhum item;
 *  2. `queued`/`sending` devolvem o item a `pending` — nada é marcado `sent`,
 *     a cadência não avança e nenhum follow-up é agendado;
 *  3. `delivered` continua contando como envio aceito (o lado que não pode
 *     quebrar);
 *  4. a campanha que pausa entre a reserva e o envio devolve o item a
 *     `pending` — e a validação que falha por outro motivo (dado faltando,
 *     campanha ainda running) continua falhando como antes.
 *
 * Segunda-feira 10h SP: dentro da janela (08–19h seg–sáb).
 */
const AGORA = new Date("2026-12-07T13:00:00Z");
const SDR = "22222222-2222-4222-2222-222222222222";

const mocks = vi.hoisted(() => ({
  item: null as Record<string, unknown> | null,
  batchActive: null as Record<string, unknown> | null,
  batchPaused: null as Record<string, unknown> | null,
  dailyLimit: 10,
  sentToday: 0,
  msgStatus: "sent" as string,
  msgErrorCode: null as string | null,
  abordagemOk: true,
  abordagemTexto:
    "Olá! A Energia Solar é referência em Campina Grande. Posso mostrar como o site novo ajuda a fechar mais orçamentos?",
  conversation: {
    status: "open",
    last_inbound_at: null as string | null,
    last_outbound_at: null as string | null,
    assigned_to_user_id: null,
    bot_silenced_until: null,
  },
  /** o que a reserva VÊ: a campanha está running e a sessão WORKING? */
  reservaVeCampanhaRodando: true,
  reservaVeSessaoWorking: true,
  /** o que a validação VÊ depois da reserva: status da campanha e contato. */
  campanhaStatusNaValidacao: "running" as string,
  contatoNaValidacao: true,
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

vi.mock("./fila-b2b-abordagem", () => ({
  gerarAbordagemDaFila: vi.fn(async () =>
    mocks.abordagemOk
      ? { ok: true, texto: mocks.abordagemTexto }
      : { ok: false, reason: "modelo_indisponivel" },
  ),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => makeMockDb()),
}));

vi.mock("@/lib/atendimento/origem", () => ({
  readServiceBoundarySupabase: vi.fn(async () => null),
  assertServiceBoundarySupabase: vi.fn(async () => undefined),
}));

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { gerarAbordagemDaFila } from "./fila-b2b-abordagem";

/** O mesmo dublê de `fila-b2b-tick.test.ts`, com os dois botões da guarda. */
function makeMockDb() {
  return {
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        maybeSingle: async () => {
          if (table === "prospecting_campaigns")
            return { data: { status: mocks.campanhaStatusNaValidacao }, error: null };
          if (table === "contacts")
            return {
              data: mocks.contatoNaValidacao
                ? {
                    id: "contact-1",
                    is_blocked: false,
                    ai_opt_out: false,
                    force_human: false,
                    is_personal: false,
                    tags: [],
                    consent: { marketing: { granted_at: "2026-12-01T00:00:00Z" } },
                    source: "whatsapp",
                    is_anonymized: false,
                  }
                : null,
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
    agent_id: SDR,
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
  // Reserva do item (CTE com SKIP LOCKED) — a guarda vive NO SQL: sem o JOIN
  // na campanha e na sessão, o teste morre aqui, não no comportamento.
  if (s.includes("FOR UPDATE OF q SKIP LOCKED")) {
    if (!s.includes("prospecting_campaigns") || !s.includes("channel_sessions"))
      throw new Error(
        "a reserva não tem a guarda de sessão (JOIN em prospecting_campaigns/channel_sessions)",
      );
    if (!s.includes("c.status = 'running'") || !s.includes("s.status = 'WORKING'"))
      throw new Error("a reserva não exige campanha running e sessão WORKING");
    const liberado = mocks.reservaVeCampanhaRodando && mocks.reservaVeSessaoWorking;
    return { rows: liberado && mocks.item ? [mocks.item] : [] };
  }
  // O re-cheque da campanha no catch da pausa no meio do envio.
  if (s.includes("select status from prospecting_campaigns"))
    return { rows: [{ status: mocks.campanhaStatusNaValidacao }] };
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
  // Teto diário
  if (s.includes("config->>'daily_limit'"))
    return { rows: [{ daily_limit: String(mocks.dailyLimit) }] };
  if (s.includes("count(*)::text AS total")) return { rows: [{ total: String(mocks.sentToday) }] };
  // Enqueue do follow-up (legal bases + dedupe + insert)
  if (s.includes("prospecting_legal_bases")) return { rows: [{ id: "lb-1", revoked_at: null }] };
  if (s.includes("SELECT id FROM public.prospecting_queue_items")) return { rows: [] };
  if (s.includes("INSERT INTO public.prospecting_queue_items"))
    return { rows: [{ id: "q-followup" }] };
  if (s.includes("FROM public.messages")) return { rows: [{ body: "Olá! Primeira mensagem." }] };
  if (s.includes("prospecting_queue_events")) return { rows: [] };
  // Carimbo de pertencimento antes do envio (conserto 15/dez).
  if (s.includes("UPDATE public.contacts") && s.includes("ai_authorized_at"))
    return { rows: [{ id: "contact-1" }] };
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
  mocks.conversation = {
    status: "open",
    last_inbound_at: null,
    last_outbound_at: null,
    assigned_to_user_id: null,
    bot_silenced_until: null,
  };
  mocks.reservaVeCampanhaRodando = true;
  mocks.reservaVeSessaoWorking = true;
  mocks.campanhaStatusNaValidacao = "running";
  mocks.contatoNaValidacao = true;
  mocks.chamadas = [];
  vi.mocked(sendMessageHandler).mockClear();
  vi.mocked(gerarAbordagemDaFila).mockClear();
});

describe("a guarda de sessão na reserva", () => {
  it("sessão fora do ar: nenhum item é reservado — a fila nem chega a tentar", async () => {
    mocks.reservaVeSessaoWorking = false;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, reason: "sem_itens_elegiveis" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    expect(vi.mocked(gerarAbordagemDaFila)).not.toHaveBeenCalled();
    // Nenhum UPDATE marcou o item (nem failed, nem pending, nem sent) e
    // nenhum evento de reserva foi gravado: a reserva não aconteceu. (A
    // recuperação de presos em reserved e a própria CTE de reserva rodam,
    // mas não tocam o item.)
    expect(chamadasCom("SET status = $3")).toHaveLength(0);
    expect(chamadasCom("SET status = 'pending'")).toHaveLength(0);
    expect(chamadasCom("INSERT INTO public.prospecting_queue_events")).toHaveLength(0);
  });

  it("campanha pausada: nenhum item é reservado — a pausa do tick não queima lead", async () => {
    mocks.reservaVeCampanhaRodando = false;

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, reason: "sem_itens_elegiveis" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    expect(chamadasCom("SET status = $3")).toHaveLength(0);
    expect(chamadasCom("SET status = 'pending'")).toHaveLength(0);
    expect(chamadasCom("INSERT INTO public.prospecting_queue_events")).toHaveLength(0);
  });

  it("campanha running + sessão WORKING: a guarda não barra o caminho feliz", async () => {
    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    expect(vi.mocked(sendMessageHandler)).toHaveBeenCalledTimes(1);
  });
});

describe("queued não é envio", () => {
  it.each(["queued", "sending"])(
    "msg.status %s: o item volta a pending — nada sai, nada é marcado sent",
    async (status) => {
      mocks.msgStatus = status;

      const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

      expect(res).toEqual({
        processed: false,
        queueItemId: "q-1",
        reason: "mensagem_em_fila_no_canal",
      });
      expect(vi.mocked(sendMessageHandler)).toHaveBeenCalledTimes(1);
      // O item voltou a pending (o UPDATE sem next_send_at é o da devolução).
      const devolvidos = chamadasCom("attempts = greatest(attempts - 1, 0)");
      expect(devolvidos).toHaveLength(1);
      // ...e NADA de sent: nenhum aceite, nenhum avanço de lote, nenhum
      // follow-up, nenhuma conversa grudada no agente.
      expect(chamadasCom("SET status = 'sent'")).toHaveLength(0);
      expect(chamadasCom("UPDATE public.prospecting_send_batches")).toHaveLength(0);
      expect(chamadasCom("INSERT INTO public.prospecting_queue_items")).toHaveLength(0);
      expect(chamadasCom("active_ai_agent_id")).toHaveLength(0);
      const failed = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "failed");
      expect(failed).toHaveLength(0);
    },
  );

  it("delivered continua contando como envio aceito", async () => {
    mocks.msgStatus = "delivered";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: true, queueItemId: "q-1", status: "sent" });
    expect(chamadasCom("INSERT INTO public.prospecting_queue_items")).toHaveLength(1);
  });
});

describe("a campanha que pausa entre a reserva e o envio", () => {
  it("campanha pausada no meio: o item volta a pending, sem falhar e sem relançar", async () => {
    mocks.campanhaStatusNaValidacao = "paused";

    const res = await processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA);

    expect(res).toEqual({ processed: false, queueItemId: "q-1", reason: "campanha_pausada" });
    expect(vi.mocked(sendMessageHandler)).not.toHaveBeenCalled();
    const devolvidos = chamadasCom("attempts = greatest(attempts - 1, 0)");
    expect(devolvidos).toHaveLength(1);
    const failed = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "failed");
    expect(failed).toHaveLength(0);
  });

  it("campanha ainda running com dado faltando: continua falhando como antes — a tradução é só para pausa", async () => {
    mocks.contatoNaValidacao = false;

    await expect(
      processarItemFilaB2BNoTick(fakePool() as never, "org-1", "req-1", AGORA),
    ).rejects.toThrow("campanha_pausada_ou_dados_indisponiveis");
    const failed = chamadasCom("SET status = $3").filter((c) => c.values?.[2] === "failed");
    expect(failed.length).toBeGreaterThanOrEqual(1);
  });
});
