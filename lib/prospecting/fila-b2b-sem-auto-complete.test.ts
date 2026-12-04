import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A CAMPANHA DA FILA B2B NÃO SE DESLIGA SOZINHA.
 *
 * O defeito: o tick marcava como `completed` toda campanha `running` sem
 * candidato na fila e sem item pendente — inclusive a campanha da fila B2B,
 * que vive de `site_ready` futuros. Nenhum caminho a reativa depois, então o
 * próximo site pronto falhava ao enviar com
 * `campanha_pausada_ou_dados_indisponiveis`. Medido no tenant 77 (campanha
 * 59586b81, sessão do canal ativa, fila vazia no momento do tick).
 *
 * A regra nova: sem candidato e sem item pendente, a campanha da fila B2B
 * fica `running` e ociosa, esperando o próximo `site_ready`. Só o tenant
 * desliga, pausando no admin. A campanha comum continua completando como
 * antes — é o comportamento que o resto do produto espera dela.
 *
 * O caso roda `sendNextCandidate` de verdade, com o banco dublado: a única
 * coisa que muda entre os dois casos é a resposta da consulta em
 * `webhook_sources` (a fonte que diz se a campanha é da fila).
 */
const id = "10000000-0000-4000-8000-000000000001";

/** Todo SQL que o caminho pediu, na ordem. */
const sqls: string[] = [];
/** A campanha é da fila B2B? Resposta da consulta em `webhook_sources`. */
const estado = { ehFilaB2B: false };

const mocks = vi.hoisted(() => ({
  knobs: vi.fn(),
}));

vi.mock("@/app/api/v1/messages/_handler", () => ({
  sendMessageHandler: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/agent-engine/agent/abordagem-de-formulario", () => ({
  gerarAbordagemDeFormulario: vi.fn(),
}));
vi.mock("@/lib/agent-engine/edge/llm/credentials", () => ({
  llmEdgeConfigFromEnv: () => ({}),
}));
vi.mock("@/lib/atendimento/origem", () => ({
  assertServiceBoundarySupabase: vi.fn(),
  beginServiceAtOrigin: vi.fn(),
}));
vi.mock("@/lib/atendimento/fronteira", () => ({
  parseServiceBoundary: (x: unknown) => x,
}));
vi.mock("@/lib/ai/elegibilidade/autorizacao", () => ({
  autorizarContatoParaIA: vi.fn(),
}));
vi.mock("@/lib/ai/elegibilidade/consulta-pre-go-live", () => ({
  decidirPreGoLiveDoCanalViaSupabase: vi.fn(),
}));
vi.mock("@/lib/agent-engine/pacing/store", () => ({
  loadChannelKnobs: mocks.knobs,
  loadPacingState: vi.fn().mockResolvedValue({ sentToday: 0 }),
  recordSend: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/agent-engine/pacing/engine", () => ({
  janelaDeEnvioAberta: () => true,
  janelaDeProspeccaoAberta: () => true,
  proximaAberturaDaProspeccao: () => new Date(Date.now() + 3600000),
  decidePacing: () => ({ allow: true, waitMs: 0 }),
  proximaAberturaDaJanela: () => new Date(Date.now() + 3600000),
  warmupCapFor: (
    _idade: number,
    degraus: Array<{ minAgeDays: number; cap: number | null }>,
  ) => {
    let cap: number | null = degraus[0]?.cap ?? null;
    for (const d of degraus) if (_idade >= d.minAgeDays) cap = d.cap;
    return cap;
  },
}));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/prospecting/store", () => ({
  withProspectingLock: vi.fn(),
  synchronizeSearch: vi.fn(),
  validateConfig: vi.fn().mockResolvedValue(undefined),
  prepararCandidatoNoEnvio: vi.fn(),
}));

import { sendNextCandidate } from "@/lib/prospecting/worker";
import type { Campaign } from "@/lib/prospecting/store";

const campaign = {
  id,
  organization_id: id,
  next_send_at: new Date(0),
  config: {
    agent_id: id,
    channel_session_id: id,
    pipeline_id: id,
    stage_id: id,
    qualified_stage_id: "10000000-0000-4000-8000-000000000002",
    instruction: "Oferta definida pelo operador",
    qualification: "Necessidade confirmada pela pessoa",
    daily_limit: 10,
    interval_minutes: 15,
    legal_basis_ref: "LIA-example",
  },
} as Campaign;

/** O banco do tick: sem candidato, sem item pendente — só muda a fonte. */
function banco() {
  return {
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      sqls.push(sql);
      if (sql.startsWith("select daily_message_limit"))
        return { rows: [{ daily_message_limit: 50 }] };
      if (sql.includes("count(*) filter"))
        return { rows: [{ campaign: 0, total: 0, retry_at: null, last_attempt: null }] };
      if (sql.startsWith("select * from prospecting_candidates")) return { rows: [] };
      if (sql.includes("prospecting_queue_items"))
        return { rows: [{ tem_pendente: false }] };
      if (sql.includes("webhook_sources"))
        return { rows: [{ eh_fila_b2b: estado.ehFilaB2B }] };
      return { rows: [] };
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sqls.length = 0;
  estado.ehFilaB2B = false;
  mocks.knobs.mockResolvedValue({ knobs: {}, numberActivatedAt: null });
});

describe("fila B2B sem candidato e sem item pendente — o auto-complete", () => {
  it("campanha da fila B2B: NÃO completa — fica running e ociosa", async () => {
    estado.ehFilaB2B = true;
    const db = banco();
    await sendNextCandidate(db as never, db as never, {} as never, campaign);

    // O caminho chegou na checagem da fonte (é ela que decide).
    const fonte = (db.query as ReturnType<typeof vi.fn>).mock.calls.find(([q]) =>
      String(q).includes("webhook_sources"),
    );
    expect(fonte?.[1], "a fonte da fila não foi consultada").toEqual([id, id]);
    // E nenhum UPDATE a marcou como terminada.
    const completou = sqls.find((q) => q.includes("set status='completed'"));
    expect(completou, "a campanha da fila foi completada com a fila vazia").toBeUndefined();
  });

  it("campanha comum: completa como antes", async () => {
    estado.ehFilaB2B = false;
    const db = banco();
    await sendNextCandidate(db as never, db as never, {} as never, campaign);

    const completou = (db.query as ReturnType<typeof vi.fn>).mock.calls.find(([q]) =>
      String(q).includes("set status='completed'"),
    );
    expect(completou?.[1], "a campanha comum não completou").toEqual([id, id]);
  });

  it("sabotagem: sem a checagem da fonte, a campanha da fila completaria", async () => {
    // A prova de que o caso 1 mede o fix, e não o dublê: com a fonte
    // respondendo "não é fila", o mesmo caminho completa.
    estado.ehFilaB2B = false;
    const db = banco();
    await sendNextCandidate(db as never, db as never, {} as never, campaign);
    expect(sqls.some((q) => q.includes("set status='completed'"))).toBe(true);
  });
});
