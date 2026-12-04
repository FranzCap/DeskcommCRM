import { describe, expect, it, vi } from "vitest";

/**
 * O DESTRAVE NO TURNO — a mensagem que chega depois do prazo não espera o cron.
 *
 * O que se prova, com o banco dublado:
 * - handoff vencido (org com prazo, número com prazo próprio, org sem
 *   configurar com o padrão de 1 h): devolve pela função injetada, com a
 *   origem automática, o prazo que venceu e o corte "agora − prazo";
 * - dentro do prazo, sem prazo (null explícito), sem agente na sessão, sem
 *   conversa: NÃO devolve;
 * - a devolução recusada (um humano assumiu no meio-tempo, ou o contato é
 *   "sempre humano" — a recusa sai da função de devolução, que é a autoridade
 *   sobre o `ai_opt_out`) vira `devolucao_recusada`, não destrave.
 *
 * NÃO prova: o turno em si (a guarda que chama isto mora em
 * `inbound-turn.ts`, e o `filtro-de-palavra-chave-no-turno.test.ts` prova o
 * par guarda+turno); nem o Postgres real.
 */

import {
  tentarDestravarHandoffVencido,
  type DevolverHandoffVencido,
} from "@/lib/escalacao/destrava-no-turno";
import { prazoDoNumeroValido } from "@/lib/escalacao/devolucao-automatica";

const ORG = "22222222-2222-4222-8222-222222222222";
const SESSAO = "33333333-3333-4333-8333-333333333333";
const CONVERSA = "44444444-4444-4444-8444-444444444444";
const AGORA = Date.parse("2026-12-03T12:00:00Z");
const min = (n: number) => new Date(AGORA - n * 60_000).toISOString();

function linhaConversa(sobre: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CONVERSA,
    organization_id: ORG,
    channel_session_id: SESSAO,
    status: "pending",
    assignee_kind: "user",
    assigned_to_user_id: null,
    assigned_at: null,
    bot_silenced_until: "infinity",
    last_handoff_at: min(61),
    last_outbound_at: null,
    status_changed_at: min(61),
    metadata: {},
    ...sobre,
  };
}

interface Cenario {
  conversa?: Record<string, unknown> | null;
  settings?: unknown;
  prazoDoNumero?: unknown;
  comAgente?: boolean;
}

function fakePool(c: Cenario) {
  const query = vi.fn(async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
    if (sql.includes("channel_routing_policies")) {
      return { rows: c.prazoDoNumero === undefined ? [] : [{ handoff_return_after_minutes: c.prazoDoNumero }] };
    }
    if (sql.includes("from conversations")) {
      return { rows: c.conversa === null ? [] : [linhaConversa(c.conversa ?? {})] };
    }
    if (sql.includes("from organizations")) {
      return { rows: [{ settings: c.settings ?? { routing: { handoff_return_after_minutes: 60 } } }] };
    }
    if (sql.includes("from ai_agents")) {
      return { rows: c.comAgente === false ? [] : [{ existe: 1 }] };
    }
    return { rows: [] };
  });
  return { query } as never;
}

const devolver = vi.fn<DevolverHandoffVencido>(async () => ({ ok: true }));

async function tentar(c: Cenario = {}) {
  devolver.mockClear();
  return tentarDestravarHandoffVencido(fakePool(c), {
    organizationId: ORG,
    conversationId: CONVERSA,
    agoraMs: AGORA,
    devolver,
  });
}

describe("prazoDoNumeroValido — a régua do número", () => {
  it("null/ausente é 'sem prazo próprio'; fora da faixa ou texto é ignorado", () => {
    expect(prazoDoNumeroValido(null)).toBeNull();
    expect(prazoDoNumeroValido(undefined)).toBeNull();
    expect(prazoDoNumeroValido(15)).toBe(15);
    expect(prazoDoNumeroValido(2)).toBeNull();
    expect(prazoDoNumeroValido(50_000)).toBeNull();
    expect(prazoDoNumeroValido("60")).toBeNull();
  });
});

describe("tentarDestravarHandoffVencido", () => {
  it("vencido com o prazo da org: devolve com a origem automática e o corte certo", async () => {
    const r = await tentar();
    expect(r).toEqual({ destravou: true, minutos: 60, minutosParado: 61 });
    expect(devolver).toHaveBeenCalledTimes(1);
    expect(devolver.mock.calls[0]?.[0]).toEqual({
      conversationId: CONVERSA,
      origem: { automatica: { minutos: 60 } },
      expectedAssignee: null,
      semSinalHumanoDesde: new Date(AGORA - 60 * 60_000).toISOString(),
    });
  });

  it("dentro do prazo: não devolve", async () => {
    const r = await tentar({ conversa: { last_handoff_at: min(20), status_changed_at: min(20) } });
    expect(r).toEqual({ destravou: false, motivo: "dentro_do_prazo" });
    expect(devolver).not.toHaveBeenCalled();
  });

  it("org sem configurar: o padrão de 1 h devolve a de 61 min e segura a de 30 min", async () => {
    const vencida = await tentar({
      settings: { routing: {} },
      conversa: { last_handoff_at: min(61), status_changed_at: min(61) },
    });
    expect(vencida).toEqual({ destravou: true, minutos: 60, minutosParado: 61 });
    const dentro = await tentar({
      settings: {},
      conversa: { last_handoff_at: min(30), status_changed_at: min(30) },
    });
    expect(dentro).toEqual({ destravou: false, motivo: "dentro_do_prazo" });
  });

  it("org que desligou (null explícito): nunca", async () => {
    const r = await tentar({ settings: { routing: { handoff_return_after_minutes: null } } });
    expect(r).toEqual({ destravou: false, motivo: "sem_prazo" });
    expect(devolver).not.toHaveBeenCalled();
  });

  it("prazo próprio do número vence o da org", async () => {
    const r = await tentar({
      prazoDoNumero: 15,
      conversa: { last_handoff_at: min(30), status_changed_at: min(30) },
    });
    expect(r).toEqual({ destravou: true, minutos: 15, minutosParado: 30 });
  });

  it("prazo do número inválido é ignorado — cai no da org", async () => {
    const r = await tentar({ prazoDoNumero: 2 });
    expect(r).toEqual({ destravou: true, minutos: 60, minutosParado: 61 });
  });

  it("sessão sem agente publicado: não devolve para ninguém", async () => {
    const r = await tentar({ comAgente: false });
    expect(r).toEqual({ destravou: false, motivo: "sessao_sem_agente" });
    expect(devolver).not.toHaveBeenCalled();
  });

  it("sem conversa: não devolve", async () => {
    const r = await tentar({ conversa: null });
    expect(r).toEqual({ destravou: false, motivo: "sem_conversa" });
    expect(devolver).not.toHaveBeenCalled();
  });

  it("sem conversationId: nem lê o banco", async () => {
    const pool = fakePool({});
    const query = (pool as { query: ReturnType<typeof vi.fn> }).query;
    const r = await tentarDestravarHandoffVencido(pool, {
      organizationId: ORG,
      conversationId: null,
      agoraMs: AGORA,
      devolver,
    });
    expect(r).toEqual({ destravou: false, motivo: "sem_conversa" });
    expect(query).not.toHaveBeenCalled();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("devolução recusada (humano assumiu no meio-tempo): não destrava", async () => {
    devolver.mockResolvedValueOnce({ ok: false as const, erro: "assignment_conflict" });
    const r = await tentar();
    expect(r).toEqual({ destravou: false, motivo: "devolucao_recusada" });
  });

  it("a pessoa respondeu há pouco: o relógio reinicia, mesmo com a passagem antiga", async () => {
    const r = await tentar({
      conversa: { last_handoff_at: min(200), last_outbound_at: min(15), status_changed_at: min(200) },
    });
    expect(r).toEqual({ destravou: false, motivo: "dentro_do_prazo" });
  });
});
