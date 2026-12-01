import fs from "node:fs";
import path from "node:path";

import type pg from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O defeito que esta suíte fecha: item sem `conversation_id` ou sem
 * `channel_session_id` era reservado, devolvido para a fila com `next_send_at` e
 * respondia `status: "reserved"`. Nunca era enviado, voltava para `pending` e era
 * reservado de novo na rodada seguinte — e cada volta chamava
 * `avancarCadenciaAposEnvio`, consumindo a cadência anti-ban que os envios de
 * verdade precisavam.
 *
 * O pool aqui é um dublê: o que se afirma é o CONTRATO (o SQL que sai e o que a
 * função devolve), não o comportamento do Postgres. A prova contra o banco de
 * verdade é outra suíte.
 */

const mockSendMessageHandler = vi.fn();
const mockMarcaDaSaida = vi.fn(async () => ({ nome: "Marca de Teste" }));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => ({})),
}));

vi.mock("@/lib/atendimento/origem", () => ({
  readServiceBoundarySupabase: vi.fn(async () => null),
  assertServiceBoundarySupabase: vi.fn(async () => {}),
}));

vi.mock("./guard", () => ({
  assertProspectingDelivery: vi.fn(async () => {}),
}));

vi.mock("@/lib/organizacao/operante", () => ({
  OrgNaoOperanteError: class OrgNaoOperanteError extends Error {},
}));

vi.mock("@/app/api/v1/messages/_handler", () => ({
  sendMessageHandler: (...args: unknown[]) => mockSendMessageHandler(...args),
}));

vi.mock("@/lib/branding/saida", () => ({
  marcaDaSaida: () => mockMarcaDaSaida(),
}));

import {
  bloquearItensSemConversaOuCanal,
  processarItemFilaB2BNoTick,
  reservarProximoItemFilaB2B,
} from "./fila-b2b-store";

const ORG = "11111111-1111-4111-a111-111111111111";
const REQ = "req-teste-1";

/** Terça 01/12/2026, 10:00 em America/Sao_Paulo (13:00 UTC): janela aberta. */
const DENTRO_DA_JANELA = new Date("2026-12-01T13:00:00Z");
/** Terça 01/12/2026, 20:00 em America/Sao_Paulo (23:00 UTC): janela fechada. */
const FORA_DA_JANELA = new Date("2026-12-01T23:00:00Z");

type Resposta = { quando: RegExp; rows?: unknown[]; rowCount?: number };

function poolDuble(respostas: Resposta[] = []) {
  const chamadas: { texto: string; valores?: unknown[] }[] = [];
  const responder = (texto: string) => {
    const achou = respostas.find((r) => r.quando.test(texto));
    const rows = achou?.rows ?? [];
    return { rows, rowCount: achou?.rowCount ?? rows.length };
  };
  const query = async (texto: string, valores?: unknown[]) => {
    chamadas.push({ texto, valores });
    return responder(texto);
  };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client };
  return { pool: pool as unknown as pg.Pool, chamadas };
}

const sqlDe = (chamadas: { texto: string }[]) => chamadas.map((c) => c.texto).join("\n");

function itemCompleto() {
  return {
    id: "item-1",
    organization_id: ORG,
    tenant_id: 2,
    lead_id: "lead-1",
    origin: "site_gerado",
    priority: 10,
    campaign_id: null,
    channel_session_id: "canal-1",
    agent_id: null,
    contact_id: null,
    conversation_id: "conversa-1",
    site_url: null,
    external_id: null,
    attempts: 1,
  };
}

describe("item sem conversa ou sem canal não trava mais a fila B2B", () => {
  beforeEach(() => {
    mockSendMessageHandler.mockReset();
    mockMarcaDaSaida.mockClear();
  });

  it("bloqueia com status terminal e o motivo legível em last_error", async () => {
    const { pool, chamadas } = poolDuble([{ quando: /WITH alvo AS/, rowCount: 3 }]);

    const bloqueados = await bloquearItensSemConversaOuCanal(pool, ORG, REQ);

    expect(bloqueados).toBe(3);
    expect(chamadas).toHaveLength(1);
    const sql = chamadas[0]!.texto;
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain("last_error");
    expect(sql).toContain("'sem_conversa_e_sem_canal'");
    expect(sql).toContain("'sem_conversa'");
    expect(sql).toContain("'sem_canal'");
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("(conversation_id IS NULL OR channel_session_id IS NULL)");
    expect(chamadas[0]!.valores).toEqual([ORG, REQ]);
  });

  it("registra o motivo na trilha, com um tipo de evento que o CHECK já aceita", async () => {
    const { pool, chamadas } = poolDuble([{ quando: /WITH alvo AS/, rowCount: 1 }]);

    await bloquearItensSemConversaOuCanal(pool, ORG, REQ);

    const sql = chamadas[0]!.texto;
    expect(sql).toContain("INSERT INTO public.prospecting_queue_events");
    expect(sql).toContain("'failed'");
    expect(sql).toContain("jsonb_build_object('motivo', alvo.last_error)");
  });

  it("não toca no lote anti-ban nem no next_send_at de ninguém", async () => {
    const { pool, chamadas } = poolDuble([{ quando: /WITH alvo AS/, rowCount: 2 }]);

    await bloquearItensSemConversaOuCanal(pool, ORG, REQ);

    const sql = sqlDe(chamadas);
    expect(sql).not.toContain("prospecting_send_batches");
    expect(sql).not.toContain("next_send_at");
  });

  it("sem item para bloquear, devolve 0 e não escreve nada além da própria consulta", async () => {
    const { pool, chamadas } = poolDuble([{ quando: /WITH alvo AS/, rowCount: 0 }]);

    expect(await bloquearItensSemConversaOuCanal(pool, ORG, REQ)).toBe(0);
    expect(chamadas).toHaveLength(1);
  });

  it("a reserva só enxerga item com conversa E canal", async () => {
    const { pool, chamadas } = poolDuble([{ quando: /WITH candidate AS/, rows: [] }]);

    expect(await reservarProximoItemFilaB2B(pool, ORG, REQ)).toBeNull();

    const sql = chamadas.find((c) => /WITH candidate AS/.test(c.texto))!.texto;
    expect(sql).toContain("q.conversation_id IS NOT NULL");
    expect(sql).toContain("q.channel_session_id IS NOT NULL");
    // As cercas que já existiam continuam de pé.
    expect(sql).toContain("FOR UPDATE OF q SKIP LOCKED");
    expect(sql).toContain("q.external_id IS NULL");
    expect(sql).toContain("b.revoked_at IS NULL");
  });

  it("o tick bloqueia ANTES de reservar e, sem item elegível, não mexe no lote", async () => {
    const { pool, chamadas } = poolDuble([
      { quando: /WITH alvo AS/, rowCount: 2 },
      { quando: /WITH candidate AS/, rows: [] },
    ]);

    const resultado = await processarItemFilaB2BNoTick(pool, ORG, REQ, DENTRO_DA_JANELA);

    expect(resultado).toEqual({ processed: false, reason: "sem_itens_elegiveis" });
    const textos = chamadas.map((c) => c.texto);
    const iBloqueio = textos.findIndex((t) => /WITH alvo AS/.test(t));
    const iReserva = textos.findIndex((t) => /WITH candidate AS/.test(t));
    expect(iBloqueio).toBeGreaterThanOrEqual(0);
    expect(iReserva).toBeGreaterThan(iBloqueio);
    expect(sqlDe(chamadas)).not.toContain("prospecting_send_batches");
  });

  it("fora da janela não bloqueia, não reserva e não escreve nada", async () => {
    const { pool, chamadas } = poolDuble();

    const resultado = await processarItemFilaB2BNoTick(pool, ORG, REQ, FORA_DA_JANELA);

    expect(resultado).toEqual({ processed: false, reason: "fora_da_janela_sao_paulo" });
    expect(chamadas).toHaveLength(0);
  });

  it("item com conversa e canal continua sendo enviado e sai como 'sent'", async () => {
    mockSendMessageHandler.mockResolvedValue({ external_id: "ext-1" });
    const { pool, chamadas } = poolDuble([
      { quando: /WITH alvo AS/, rowCount: 0 },
      { quando: /WITH candidate AS/, rows: [itemCompleto()] },
      {
        quando: /FROM public\.prospecting_send_batches/,
        rows: [
          {
            id: "lote-1",
            batch_number: 1,
            messages_in_batch: 0,
            target_batch_size: 3,
            pause_until: null,
            next_send_at: null,
            status: "active",
          },
        ],
      },
    ]);

    const resultado = await processarItemFilaB2BNoTick(pool, ORG, REQ, DENTRO_DA_JANELA);

    expect(resultado).toEqual({ processed: true, queueItemId: "item-1", status: "sent" });
    expect(mockSendMessageHandler).toHaveBeenCalledTimes(1);
    expect(sqlDe(chamadas)).toContain("SET status = 'sent'");
  });

  it("o círculo antigo não existe mais no código", () => {
    const fonte = fs.readFileSync(
      path.join(process.cwd(), "lib/prospecting/fila-b2b-store.ts"),
      "utf8",
    );
    // O retorno que devolvia o item para a fila sem enviar.
    expect(fonte).not.toContain('status: "reserved"');
    // E o bloqueio é chamado pelo tick, não só exportado.
    expect(fonte).toContain("await bloquearItensSemConversaOuCanal(pool, organizationId, requestId)");
  });
});
