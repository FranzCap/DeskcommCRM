/**
 * Teto de silêncio com default de 30 dias (fila única, item 4).
 *
 * Sem `max_silence_minutes` explícito no pointer, a varredura usava `desdeIso`
 * indefinido — sem teto — e a reativação de um fluxo reinscrevia quem estava
 * calado há meses. Agora vale o padrão de 30 dias (`MAX_SILENCIO_MINUTOS`):
 * todos os pointers já publicados ganham o teto sem republicação. O valor
 * explícito sempre vence o default.
 */
import { describe, expect, it, vi } from "vitest";

import {
  runSilenceSweep,
  type SilencePointer,
  type SilenceSweepDb,
} from "./silence-sweep";

const CLOCK = () => new Date("2026-09-23T12:00:00Z");

function dbComPointer(pointer: SilencePointer, espiar: SilenceSweepDb["loadSilentContactIds"]): SilenceSweepDb {
  return {
    loadActiveSilencePointers: async () => [pointer],
    loadSilentContactIds: espiar,
    loadContatosComRetornoVivo: async () => new Set<string>(),
    loadEncerramentosDoFluxo: async () => new Map(),
    loadContatosComPessoaNoComando: async () => new Set<string>(),
    loadContatosComInscricaoViva: async () => new Set<string>(),
    loadTriggerNode: async () => ({ id: "t", pedeAgente: false }),
    loadContactIdsEmCooldown: async () => new Set(),
    insertEnrollment: async () => ({ inserted: true }),
  };
}

describe("teto de silencio com default de 30 dias", () => {
  it("pointer sem max_silence_minutes: desdeIso = agora - 30 dias", async () => {
    const espiar = vi.fn(
      async (_orgId: string, _cutoffIso: string, _segments: string[], _desdeIso?: string) => ["contato"],
    );
    const db = dbComPointer(
      {
        id: "p-1",
        organization_id: "org-1",
        active_version_id: "v-1",
        threshold_minutes: 1440,
        segments: [],
      },
      espiar,
    );

    await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: CLOCK,
    });

    expect(espiar).toHaveBeenCalledWith(
      "org-1",
      "2026-09-22T12:00:00.000Z",
      [],
      "2026-08-24T12:00:00.000Z",
    );
  });

  it("pointer com teto explicito: respeita o valor (7 dias)", async () => {
    const espiar = vi.fn(
      async (_orgId: string, _cutoffIso: string, _segments: string[], _desdeIso?: string) => ["contato"],
    );
    const db = dbComPointer(
      {
        id: "p-1",
        organization_id: "org-1",
        active_version_id: "v-1",
        threshold_minutes: 1440,
        segments: [],
        max_silence_minutes: 10_080,
      },
      espiar,
    );

    await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: CLOCK,
    });

    expect(espiar).toHaveBeenCalledWith(
      "org-1",
      "2026-09-22T12:00:00.000Z",
      [],
      "2026-09-16T12:00:00.000Z",
    );
  });

  it("teto menor ou igual ao minimo: sem desdeIso (comportamento de antes)", async () => {
    const espiar = vi.fn(
      async (_orgId: string, _cutoffIso: string, _segments: string[], _desdeIso?: string) => ["contato"],
    );
    const db = dbComPointer(
      {
        id: "p-1",
        organization_id: "org-1",
        active_version_id: "v-1",
        threshold_minutes: 1440,
        segments: [],
        max_silence_minutes: 60,
      },
      espiar,
    );

    await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: CLOCK,
    });

    expect(espiar).toHaveBeenCalledWith("org-1", "2026-09-22T12:00:00.000Z", [], undefined);
  });
});
