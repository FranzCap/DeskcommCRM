import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { applyLeadStateUpdate } from "@/lib/agent-engine/agent/lead-state";

import { encerrarFollowupsDaProspeccao } from "./encerrar-pela-recusa";
import { runSilenceSweep, type SilenceSweepDb } from "./silence-sweep";

/**
 * RECUSOU → PERDIDO → SEM FOLLOW-UP (dono, 12/12/2026).
 *
 * Antes: marcar `lost` era só um estágio. A inscrição viva seguia andando, o
 * item `followup` pendente na fila única seguia elegível (medido em produção:
 * contato `lost` com item pendente) e o gatilho de silêncio reinscrevia
 * depois do cooldown, porque nenhum caminho do motor lia `lead_state` nem o
 * consent. A frase determinística também não alcançava o item da fila.
 *
 * Sabotagem: tirar o cancelamento de `applyLeadStateUpdate` deixa o 1º caso
 * vermelho; tirar a leitura de perdidos do sweep deixa o 3º; tirar o
 * cancelamento do item de `encerrarFollowupsDaProspeccao` deixa o 4º.
 */

function bancoDoLeadState(estagioAtual: string) {
  const consultas: string[] = [];
  const db = {
    async query(sql: string) {
      consultas.push(sql);
      if (sql.includes("from lead_state")) {
        return {
          rows: [
            {
              id: "ls-1",
              organization_id: "org-1",
              contact_id: "contato-1",
              stage: estagioAtual,
              qualification: {},
              next_action: null,
              next_action_seq: 0,
              updated_at: new Date(),
            },
          ],
        };
      }
      return {
        rows: [
          {
            id: "ls-1",
            organization_id: "org-1",
            contact_id: "contato-1",
            stage: "lost",
            qualification: {},
            next_action: null,
            next_action_seq: 0,
            updated_at: new Date(),
          },
        ],
      };
    },
  };
  return { db: db as never, consultas };
}

describe("marcar perdido encerra o follow-up", () => {
  it("lost cancela inscrição viva e item followup pendente, sem tocar abordagem", async () => {
    const { db, consultas } = bancoDoLeadState("contacted");
    const r = await applyLeadStateUpdate(
      db,
      { tenantId: "org-1", leadId: "contato-1" },
      { stage: "lost", reason: "disse que não tem interesse" },
    );
    expect(r.ok).toBe(true);
    const cancelamento = consultas.find((q) => q.includes("followup_enrollments"));
    expect(cancelamento).toBeDefined();
    expect(cancelamento).toContain("status = 'cancelled'");
    expect(cancelamento).toContain("cancel_reason = 'lead_perdido'");
    expect(cancelamento).toContain("prospecting_queue_items");
    expect(cancelamento).toContain("finalidade = 'followup'");
    expect(cancelamento).toContain("status = 'pending'");
    expect(cancelamento).not.toContain("abordagem_inicial");
  });

  it("avanço comum não cancela nada", async () => {
    const { db, consultas } = bancoDoLeadState("contacted");
    const r = await applyLeadStateUpdate(
      db,
      { tenantId: "org-1", leadId: "contato-1" },
      { stage: "qualifying" },
    );
    expect(r.ok).toBe(true);
    expect(consultas.some((q) => q.includes("followup_enrollments"))).toBe(false);
  });
});

describe("gatilho de silêncio não reinscreve quem recusou", () => {
  it("pula o perdido/recusado e inscreve só o outro", async () => {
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
      loadSilentContactIds: async () => ["contato-perdido", "contato-b"],
      loadContatosComRetornoVivo: async () => new Set<string>(),
      loadEncerramentosDoFluxo: async () => new Map(),
      loadContatosComPessoaNoComando: async () => new Set<string>(),
      loadTriggerNode: async () => ({ id: "no-trigger", pedeAgente: false }),
      loadContactIdsEmCooldown: async () => new Set<string>(),
      loadContatosComInscricaoViva: async () => new Set<string>(),
      loadContatosPerdidosOuRecusados: async (_org, contactIds) =>
        new Set(contactIds.filter((id) => id === "contato-perdido")),
      insertEnrollment: async (input) => {
        inscritos.push(input.contact_id);
        return { inserted: true };
      },
    };
    const summary = await runSilenceSweep({
      db,
      gateDb: { loadEnabledPublishedFollowupAgents: async () => [] },
      clock: () => new Date("2026-12-12T12:00:00.000Z"),
    });
    expect(inscritos).toEqual(["contato-b"]);
    expect(summary.skipped_lead_perdido).toBe(1);
  });
});

describe("recusa determinística cancela o item da fila", () => {
  it("cancela item followup pendente mesmo sem inscrição viva", async () => {
    const updates: Array<{ tabela: string; patch: Record<string, unknown>; filtros: unknown[] }> = [];
    const admin = {
      from(tabela: string) {
        const filtros: unknown[] = [];
        let patch: Record<string, unknown> | null = null;
        const chain: Record<string, unknown> = {
          select: () => chain,
          update: (p: Record<string, unknown>) => {
            patch = p;
            return chain;
          },
          insert: async () => ({ data: null, error: null }),
          eq: (c: string, v: unknown) => {
            filtros.push([c, v]);
            return chain;
          },
          in: (c: string, v: unknown) => {
            filtros.push([c, v]);
            return chain;
          },
          then: (resolve: (v: unknown) => void) => {
            if (patch) {
              updates.push({ tabela, patch, filtros });
              const data = tabela === "prospecting_queue_items" ? [{ id: "item-1" }] : [];
              return Promise.resolve({ data, error: null }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      },
    };
    const total = await encerrarFollowupsDaProspeccao(admin as never, {
      organizationId: "org-1",
      contactId: "contato-1",
      conversationId: "conversa-1",
    });
    expect(total).toBe(1);
    const doItem = updates.find((u) => u.tabela === "prospecting_queue_items");
    expect(doItem?.patch).toMatchObject({ status: "cancelled" });
    expect(doItem?.filtros).toContainEqual(["finalidade", "followup"]);
    expect(doItem?.filtros).toContainEqual(["status", "pending"]);
  });
});
