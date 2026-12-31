/**
 * FILA ÚNICA (PR 4) — a ponte do fluxo para a fila B2B.
 *
 * O que estes testes provam:
 *  1. só `action`/`send_message` com objetivo (`prompt_hint`) e sem mídia vai
 *     para a fila — a confirmação do `match_reply`, classify, mídia e passo
 *     sem objetivo seguem para `job_queue`; texto pronto não é enviável;
 *  2. o item nasce com finalidade followup, indicação de objetivo, vínculo
 *     inscrição/nó e chave de idempotência por passo (toques do mesmo nó em
 *     voltas diferentes não colidem);
 *  3. lead resolve inscrição → demanda da fronteira → card mais recente;
 *  4. sem campanha/lead a ponte LANÇA com o motivo (o motor grava
 *     turn_discarded e rearma — nunca item órfão nem toque morto calado);
 *  5. sem pool, cai para job_queue em vez de matar o toque;
 *  6. retry com item já na fila (mesma inscrição) é sucesso, não duplicado.
 */
import { describe, expect, it, vi } from "vitest";

import type { FollowupJobRequest } from "./engine";
import {
  criarEnqueueJobFollowup,
  deveIrParaFilaB2B,
  ESTACIONAMENTO_NA_FILA_MS,
} from "./enfileirar-na-fila-b2b";

const AGORA = new Date("2026-12-11T13:00:00Z");

function job(overrides: Partial<FollowupJobRequest["payload"]> = {}): FollowupJobRequest {
  return {
    organization_id: "org-1",
    contact_id: "contact-1",
    payload: {
      service_boundary: null,
      followup_enrollment_id: "enr-1",
      node_id: "msg-1",
      node_type: "action",
      source_step_key: "msg-1:4",
      purpose: "send_message",
      prompt_hint: "Pergunte se a pessoa conseguiu abrir a demonstração e ajude no próximo passo.",
      ...overrides,
    },
  };
}

const RESOLUCAO = {
  enrollment_lead_id: "lead-1" as string | null,
  enrollment_conversation_id: "conv-1",
  fila_b2b_tenant_id: 82 as number | null,
  fila_b2b_campaign_id: "camp-1" as string | null,
  fila_b2b_channel_session_id: "chan-1",
  fila_b2b_agent_id: "agent-fonte",
  campaign_status: "running" as string | null,
  campaign_agent_id: "agent-campanha",
  conversation_id: "conv-1" as string | null,
  conversation_channel_session_id: "chan-conv",
};

function montar(
  opcoes: {
    resolucao?: Partial<typeof RESOLUCAO>;
    demanda?: { lead_id: string | null; contact_id: string | null } | null;
    crmLead?: string | null;
    existente?: { id: string; status: string; followup_enrollment_id: string | null } | null;
    ativo?: { followup_enrollment_id: string | null } | null;
    resultadoEnqueue?: {
      created: boolean;
      queueItemId: string | null;
      legalBasisId: string | null;
      reason?: string;
    };
    statusCriado?: string;
    semPool?: boolean;
  } = {},
) {
  const resolucao = { ...RESOLUCAO, ...opcoes.resolucao };
  const jobQueue: Array<Record<string, unknown>> = [];
  const admin = {
    from: (tabela: string) => ({
      insert: async (row: Record<string, unknown>) => {
        if (tabela === "job_queue") jobQueue.push(row);
        return { error: null };
      },
    }),
  } as never;

  const query = vi.fn(async (sql: string) => {
    const s = String(sql);
    if (s.includes("FROM public.followup_enrollments e")) return { rows: [resolucao] };
    if (s.includes("FROM public.demandas")) return { rows: opcoes.demanda ? [opcoes.demanda] : [] };
    if (s.includes("FROM public.crm_leads"))
      return { rows: opcoes.crmLead ? [{ id: opcoes.crmLead }] : [] };
    if (s.includes("prospecting_legal_bases")) return { rows: [{ reference: "ref-abordagem" }] };
    if (s.includes("WHERE idempotency_key"))
      return { rows: opcoes.existente ? [opcoes.existente] : [] };
    if (s.includes("status IN ('pending', 'reserved')"))
      return { rows: opcoes.ativo ? [opcoes.ativo] : [] };
    if (s.includes("SELECT status FROM public.prospecting_queue_items"))
      return { rows: [{ status: opcoes.statusCriado ?? "pending" }] };
    throw new Error(`SQL não previsto no dublê: ${s.slice(0, 90)}`);
  });
  const pool = { query } as never;

  const enfileirar = vi.fn(
    async () =>
      opcoes.resultadoEnqueue ?? { created: true, queueItemId: "q-1", legalBasisId: "lb-1" },
  );
  const completar = vi.fn(async () => {});

  const enqueueJob = criarEnqueueJobFollowup({
    admin,
    obterPool: () => {
      if (opcoes.semPool) throw new Error("SUPABASE_DB_URL ausente");
      return pool;
    },
    enfileirar: enfileirar as never,
    completar: completar as never,
    agora: () => AGORA,
  });

  return { enqueueJob, enfileirar, completar, jobQueue };
}

describe("deveIrParaFilaB2B — só action/send_message com objetivo e sem mídia", () => {
  it("action com prompt_hint (objetivo para o agente escrever) vai para a fila", () => {
    expect(deveIrParaFilaB2B(job())).toBe(true);
  });

  it("confirmação do match_reply NÃO vai (mesmo formato, outro nó)", () => {
    expect(deveIrParaFilaB2B(job({ node_type: "match_reply" }))).toBe(false);
  });

  it("classify, mídia e passo sem objetivo ficam no job_queue", () => {
    expect(deveIrParaFilaB2B(job({ purpose: "classify", prompt_hint: undefined }))).toBe(false);
    expect(deveIrParaFilaB2B(job({ media_url: "https://x/img.png" }))).toBe(false);
    // Sem objetivo não há o que o agente escrever — e texto pronto não entra
    // no lugar: o payload nem carrega corpo enviável.
    expect(deveIrParaFilaB2B(job({ prompt_hint: undefined }))).toBe(false);
    expect(deveIrParaFilaB2B(job({ prompt_hint: "   " }))).toBe(false);
  });
});

describe("criarEnqueueJobFollowup — o toque nasce na fila B2B", () => {
  it("enfileira com finalidade, objetivo (sem texto fixo), vínculo e chave por passo; estaciona a inscrição", async () => {
    const { enqueueJob, enfileirar, completar, jobQueue } = montar();

    const retorno = await enqueueJob(job());

    expect(jobQueue).toHaveLength(0);
    expect(enfileirar).toHaveBeenCalledTimes(1);
    const input = (enfileirar.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(input).toMatchObject({
      organizationId: "org-1",
      tenantId: 82,
      leadId: "lead-1",
      origin: "site_gerado",
      reference: "ref-abordagem",
      campaignId: "camp-1",
      channelSessionId: "chan-1",
      agentId: "agent-campanha",
      contactId: "contact-1",
      conversationId: "conv-1",
      finalidade: "followup",
      idempotencyKey: "followup-flow:82:enr-1:msg-1:4",
      indicacao: {
        objetivo_passo: "Pergunte se a pessoa conseguiu abrir a demonstração e ajude no próximo passo.",
      },
      followupEnrollmentId: "enr-1",
      followupNodeId: "msg-1",
    });
    expect(input).not.toHaveProperty("textoFixo");
    expect(input.nextSendAt).toEqual(AGORA);
    // Estacionamento: deferred na inscrição + adiarAte para o motor não
    // gastar rechecks enquanto o item espera a fila.
    expect(completar).toHaveBeenCalledTimes(1);
    const resultado = (completar.mock.calls[0] as unknown[])[4] as { kind: string; reason: string };
    expect(resultado).toMatchObject({ kind: "deferred", reason: "fila_b2b_aguardando_envio" });
    expect(retorno?.adiarAte).toEqual(new Date(AGORA.getTime() + ESTACIONAMENTO_NA_FILA_MS));
  });

  it("lead sem vínculo na inscrição resolve pela demanda da fronteira", async () => {
    const { enqueueJob, enfileirar } = montar({
      resolucao: { enrollment_lead_id: null },
      demanda: { lead_id: "lead-demanda", contact_id: "contact-1" },
    });
    const j = job();
    j.payload.service_boundary = {
      organization_id: "org-1",
      contact_id: "contact-1",
      conversation_id: "conv-1",
      service_revision: 1,
      demanda_id: "dem-1",
      demanda_revision: 1,
    };
    await enqueueJob(j);
    const input = (enfileirar.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(input.leadId).toBe("lead-demanda");
  });

  it("sem lead em lugar nenhum, lança com o motivo (motor rearma)", async () => {
    const { enqueueJob, enfileirar } = montar({
      resolucao: { enrollment_lead_id: null },
      crmLead: null,
    });
    await expect(enqueueJob(job())).rejects.toThrow("fila_b2b_sem_lead");
    expect(enfileirar).not.toHaveBeenCalled();
  });

  it("sem campanha, lança com o motivo — nunca item órfão", async () => {
    const { enqueueJob } = montar({
      resolucao: { fila_b2b_campaign_id: null, campaign_status: null },
    });
    await expect(enqueueJob(job())).rejects.toThrow("fila_b2b_sem_campanha");
  });

  it("campanha pausada enfileira mesmo assim (o item espera; a inscrição estaciona)", async () => {
    const { enqueueJob, enfileirar } = montar({ resolucao: { campaign_status: "paused" } });
    const retorno = await enqueueJob(job());
    expect(enfileirar).toHaveBeenCalledTimes(1);
    expect(retorno?.adiarAte).toBeInstanceOf(Date);
  });

  it("retry com o item já na fila é sucesso, sem duplicar", async () => {
    const { enqueueJob, enfileirar } = montar({
      existente: { id: "q-1", status: "pending", followup_enrollment_id: "enr-1" },
    });
    const retorno = await enqueueJob(job());
    expect(enfileirar).not.toHaveBeenCalled();
    expect(retorno?.adiarAte).toBeInstanceOf(Date);
  });

  it("dedup contra item ativo de OUTRO dono lança com o motivo", async () => {
    const { enqueueJob } = montar({
      resultadoEnqueue: {
        created: false,
        queueItemId: null,
        legalBasisId: "lb-1",
        reason: "duplicate_lead_campaign_active",
      },
      ativo: { followup_enrollment_id: null },
    });
    await expect(enqueueJob(job())).rejects.toThrow(
      "fila_b2b_recusou:duplicate_lead_campaign_active",
    );
  });

  it("item que nasce blocked_lgpd lança com o motivo (não estaciona a inscrição)", async () => {
    const { enqueueJob } = montar({ statusCriado: "blocked_lgpd" });
    await expect(enqueueJob(job())).rejects.toThrow("fila_b2b_item_blocked_lgpd");
  });

  it("sem pool, o toque cai para job_queue em vez de morrer", async () => {
    const { enqueueJob, jobQueue } = montar({ semPool: true });
    const retorno = await enqueueJob(job());
    expect(retorno).toBeUndefined();
    expect(jobQueue).toHaveLength(1);
    expect(jobQueue[0]).toMatchObject({ kind: "followup_turn", contact_id: "contact-1" });
  });

  it("classify segue para job_queue sem tocar na fila", async () => {
    const { enqueueJob, enfileirar, jobQueue } = montar();
    await enqueueJob(job({ purpose: "classify", prompt_hint: undefined, node_type: "ai_classify" }));
    expect(enfileirar).not.toHaveBeenCalled();
    expect(jobQueue).toHaveLength(1);
  });
});
