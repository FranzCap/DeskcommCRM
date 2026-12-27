import { describe, expect, it } from "vitest";

import { runSilenceSweep, type SilenceSweepDb } from "./silence-sweep";

/**
 * DEDUP ESTENDIDO — O SWEEP NÃO INSCREVE QUEM JÁ TEM FOLLOW-UP NA FILA
 * (fila única, item 3).
 *
 * A varredura de silêncio inscreve contatos silenciosos no fluxo; a fila B2B
 * também agenda follow-ups para contatos silenciosos. Sem o dedup, o mesmo
 * contato ganhava DOIS follow-ups paralelos — um da fila (texto da régua da
 * fila, ritmo do tick) e um do fluxo (texto do roteiro, ritmo do cron) — com
 * texto e ritmo diferentes, e nenhum dos dois sabendo do outro. O outro
 * sentido do dedup vive em `agendarFollowUpFilaB2B` (a fila não agenda para
 * quem tem enrollment vivo); aqui vive este sentido: o sweep pula quem já
 * tem follow-up ATIVO na fila (`pending` ou `reserved`).
 *
 * Fail-open: o método é opcional na interface — um adapter sem ele devolve
 * conjunto vazio e o sweep inscreve como antes. O terceiro caso mede isso:
 * o mesmo mundo, sem o método, inscreve os dois.
 */

function mundo(opts: { comFollowupNaFila: Set<string> | null }) {
  const inscritos: string[] = [];

  const db: SilenceSweepDb = {
    loadActiveSilencePointers: async () => [
      {
        id: "pointer-1",
        organization_id: "org-1",
        active_version_id: "version-1",
        threshold_minutes: 120,
        segments: [],
      },
    ],
    loadSilentContactIds: async () => ["contato-a", "contato-b"],
    loadContatosComRetornoVivo: async () => new Set<string>(),
    loadEncerramentosDoFluxo: async () => new Map(),
    loadContatosComPessoaNoComando: async () => new Set<string>(),
    loadTriggerNode: async () => ({ id: "no-trigger", pedeAgente: false }),
    loadContactIdsEmCooldown: async () => new Set<string>(),
    insertEnrollment: async (input) => {
      inscritos.push(input.contact_id);
      return { inserted: true };
    },
    loadContatosComInscricaoViva: async () => new Set<string>(),
    // Método ausente quando `comFollowupNaFila` é null (fail-open).
    ...(opts.comFollowupNaFila
      ? {
          loadContatosComFollowupNaFila: async (_org: string, contactIds: string[]) =>
            new Set(contactIds.filter((id) => opts.comFollowupNaFila!.has(id))),
        }
      : {}),
  };

  return { db, inscritos };
}

describe("runSilenceSweep — dedup estendido: follow-up ativo na fila", () => {
  it("pula o contato com follow-up ativo na fila e inscreve só o outro", async () => {
    const { db, inscritos } = mundo({ comFollowupNaFila: new Set(["contato-a"]) });

    const summary = await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: () => new Date("2026-12-10T12:00:00.000Z"),
    });

    expect(inscritos).toEqual(["contato-b"]);
    expect(summary.enrolled).toBe(1);
    expect(summary.skipped_followup_na_fila).toBe(1);
  });

  it("sem follow-up na fila, inscreve os dois (o dedup não barra nada)", async () => {
    const { db, inscritos } = mundo({ comFollowupNaFila: new Set() });

    const summary = await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: () => new Date("2026-12-10T12:00:00.000Z"),
    });

    expect(inscritos).toEqual(["contato-a", "contato-b"]);
    expect(summary.enrolled).toBe(2);
    expect(summary.skipped_followup_na_fila).toBe(0);
  });

  it("fail-open: adapter sem o método inscreve como antes (nenhum skip)", async () => {
    const { db, inscritos } = mundo({ comFollowupNaFila: null });

    const summary = await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: () => new Date("2026-12-10T12:00:00.000Z"),
    });

    expect(inscritos).toEqual(["contato-a", "contato-b"]);
    expect(summary.enrolled).toBe(2);
    expect(summary.skipped_followup_na_fila).toBe(0);
  });
});
