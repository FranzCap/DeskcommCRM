import { beforeEach, describe, expect, it, vi } from "vitest";
import { varrerFollowUpsVencidosFilaB2B } from "./fila-b2b-store";

/**
 * Varredura de follow-ups vencidos da Fila B2B (decisão do usuário,
 * 04/dez/2026): o follow-up passa a ir PELA FILA, no ritmo dela, para
 * TODOS os tenants.
 *
 * O defeito que ela fecha: o follow-up só era agendado no passo 7 do tick,
 * logo depois de uma abordagem ENVIADA PELA FILA. A abordagem que saiu POR
 * FORA da fila — envio direto pelo canal (os 22 follow-ups de 04/dez), turno ao vivo,
 * ou antes do rewire — nunca ganhou item de follow-up, e sem varredura ela
 * morria sem próximo passo. A varredura encontra essas abordagens vencidas
 * (2 dias sem resposta) e as enfileira.
 *
 * O pool é um dublê, no mesmo molde de `fila-b2b-enqueue.test.ts`: o SELECT
 * da varredura devolve linhas fixas (a elegibilidade da conversa já foi
 * aplicada pelo SQL — o teste verifica o que a varredura FAZ com cada
 * linha), e o enqueue interno roda de verdade contra o dublê.
 *
 * O que o SQL da varredura filtra (e por isso NÃO é testado aqui, e sim
 * pelo `NOT EXISTS` + as condições da conversa no próprio SELECT): lead
 * que respondeu, conversa silenciada/fechada/com humano, abordagem com
 * menos de 2 dias, e lead que já tem follow-up. Aqui se mede: enfileirar
 * o devido, com `next_send_at` na data da abordagem + 2 dias; não duplicar
 * quando o enqueue barra; e não parar a varredura por causa de um lead.
 */

const h = vi.hoisted(() => ({
  /** Linhas que o SELECT da varredura devolve (abordagens vencidas). */
  linhasDaVarredura: [] as Array<Record<string, unknown>>,
  /** Leads cujo enqueue ativo já existe (dedupe por lead+campaign). */
  ativoExistentePara: new Set<string>(),
  /** Contatos com enrollment VIVO no fluxo (dedup estendido, fila única item 3). */
  enrollmentVivoPara: new Set<string>(),
  /** Leads cujo INSERT na fila explode (para medir a tolerância a falha). */
  falharInsertPara: new Set<string>(),
  insertsNaFila: 0,
  /** Valores do último INSERT na fila (ordem das colunas do INSERT). */
  ultimoInsertFila: null as unknown[] | null,
}));

function abordagem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "q-abordagem-1",
    organization_id: "org-1",
    tenant_id: 2,
    lead_id: "lead-1",
    origin: "site_gerado",
    finalidade: "abordagem_inicial",
    priority: 10,
    status: "sent",
    campaign_id: "camp-1",
    channel_session_id: "chan-1",
    agent_id: "22222222-2222-4222-2222-222222222222",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    site_url: "https://app.seunegociofralib.site/sites/2/demo/",
    external_id: "3EB0ABC",
    attempts: 1,
    // Terça 01/dez 13:00 UTC = 10:00 -03, dentro da janela. +2 dias =
    // quinta 03/dez 13:00 UTC, também dentro — o follow-up nasce elegível.
    sent_at: "2026-12-01T13:00:00.000Z",
    reference: "ref-1",
    ...overrides,
  };
}

function fakePool(): unknown {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    const s = String(sql);
    if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
    // O SELECT da varredura: o único com NOT EXISTS + bot_silenced_until.
    // O LIMIT é o 3º parâmetro — o dublê o respeita, como o banco faria.
    if (s.includes("NOT EXISTS") && s.includes("bot_silenced_until")) {
      const limite = Number(values?.[2] ?? h.linhasDaVarredura.length);
      return { rows: h.linhasDaVarredura.slice(0, limite) };
    }
    if (s.includes("prospecting_legal_bases")) {
      return { rows: [{ id: "lb-1", revoked_at: null }] };
    }
    // Dedup estendido (fila única, item 3): enrollment vivo no fluxo barra
    // o follow-up da fila. O contato é o 2º parâmetro da checagem.
    if (s.includes("FROM public.followup_enrollments")) {
      const contactId = String(values?.[1] ?? "");
      return { rows: h.enrollmentVivoPara.has(contactId) ? [{ um: 1 }] : [] };
    }
    // O agente da campanha (conserto multi-tenant): lido na ingestão do
    // follow-up — sem agente configurado, cai para o mapa fixo.
    if (s.includes("prospecting_campaigns")) {
      return { rows: [] };
    }
    if (s.includes("SELECT id FROM public.prospecting_queue_items")) {
      const leadId = String(values?.[1] ?? "");
      return { rows: h.ativoExistentePara.has(leadId) ? [{ id: "q-existente" }] : [] };
    }
    if (s.includes("INSERT INTO public.prospecting_queue_items")) {
      const leadId = String(values?.[2] ?? "");
      if (h.falharInsertPara.has(leadId)) {
        throw new Error("banco fora do ar no INSERT da fila");
      }
      h.insertsNaFila += 1;
      h.ultimoInsertFila = values ?? null;
      return { rows: [{ id: "q-followup-novo" }] };
    }
    if (s.includes("prospecting_queue_events")) return { rows: [] };
    throw new Error(`SQL não previsto no dublê: ${s.slice(0, 80)}`);
  });
  return {
    query,
    connect: async () => ({ query, release: () => {} }),
  };
}

beforeEach(() => {
  h.linhasDaVarredura = [];
  h.ativoExistentePara = new Set();
  h.enrollmentVivoPara = new Set();
  h.falharInsertPara = new Set();
  h.insertsNaFila = 0;
  h.ultimoInsertFila = null;
});

describe("varrerFollowUpsVencidosFilaB2B", () => {
  it("enfileira o follow-up da abordagem vencida, vencendo na data da abordagem + 2 dias", async () => {
    h.linhasDaVarredura = [abordagem()];

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 1, agendados: 1, ignorados: 0, erros: 0 });
    expect(h.insertsNaFila).toBe(1);
    // Ordem das colunas do INSERT: org, tenant, lead, origin, finalidade,
    // priority, status, campaign, channel, agent_id, contact, conversation,
    // site_url, legal_basis, idempotency_key, next_send_at.
    expect(h.ultimoInsertFila?.[4]).toBe("followup");
    expect(h.ultimoInsertFila?.[2]).toBe("lead-1");
    expect(h.ultimoInsertFila?.[15]).toBe("2026-12-03T13:00:00.000Z");
  });

  it("nada a fazer quando nenhuma abordagem venceu", async () => {
    h.linhasDaVarredura = [];

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 0, agendados: 0, ignorados: 0, erros: 0 });
    expect(h.insertsNaFila).toBe(0);
  });

  it("não duplica quando o enqueue barra por item ativo do mesmo lead+campaign", async () => {
    h.linhasDaVarredura = [abordagem()];
    h.ativoExistentePara.add("lead-1");

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 1, agendados: 0, ignorados: 1, erros: 0 });
    expect(h.insertsNaFila).toBe(0);
  });

  it("não agenda o follow-up da fila quando o contato já tem enrollment vivo no fluxo (dedup estendido)", async () => {
    h.linhasDaVarredura = [abordagem()];
    h.enrollmentVivoPara.add("contact-1");

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 1, agendados: 0, ignorados: 1, erros: 0 });
    expect(h.insertsNaFila).toBe(0);
  });

  it("o lead com enrollment vivo não para a varredura dos outros", async () => {
    h.linhasDaVarredura = [
      abordagem({ id: "q-a", lead_id: "lead-a", contact_id: "contact-a" }),
      abordagem({ id: "q-b", lead_id: "lead-b", contact_id: "contact-b" }),
    ];
    h.enrollmentVivoPara.add("contact-a");

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 2, agendados: 1, ignorados: 1, erros: 0 });
    expect(h.insertsNaFila).toBe(1);
    expect(h.ultimoInsertFila?.[2]).toBe("lead-b");
  });

  it("um lead com falha não para a varredura dos outros", async () => {
    h.linhasDaVarredura = [
      abordagem({ id: "q-a", lead_id: "lead-ruim" }),
      abordagem({ id: "q-b", lead_id: "lead-bom" }),
    ];
    h.falharInsertPara.add("lead-ruim");

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1");

    expect(res).toMatchObject({ verificados: 2, agendados: 1, ignorados: 0, erros: 1 });
    expect(h.insertsNaFila).toBe(1);
    expect(h.ultimoInsertFila?.[2]).toBe("lead-bom");
  });

  it("respeita o limite por rodada (o resto fica para a próxima)", async () => {
    h.linhasDaVarredura = [
      abordagem({ id: "q-1", lead_id: "lead-1" }),
      abordagem({ id: "q-2", lead_id: "lead-2" }),
      abordagem({ id: "q-3", lead_id: "lead-3" }),
    ];

    const res = await varrerFollowUpsVencidosFilaB2B(fakePool() as never, "org-1", "req-1", {
      limite: 2,
    });

    expect(res).toMatchObject({ verificados: 2, agendados: 2, ignorados: 0, erros: 0 });
    expect(h.insertsNaFila).toBe(2);
  });
});
