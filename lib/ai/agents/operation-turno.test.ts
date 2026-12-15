import { describe, expect, it } from "vitest";
import { assertAgentOperationDoTurnoPg } from "./operation";

const ctx = { organizationId: "org", agentId: "agent", versionId: "v1", revision: "1" };
const dbCom = (row: unknown) => ({ query: async () => ({ rows: row ? [row] : [] }) }) as never;

describe("turno termina na versão que começou (15/dez)", () => {
  it("publicar versão nova no meio não veta: automático e despausado passa", async () => {
    await expect(
      assertAgentOperationDoTurnoPg(
        dbCom({ operation_mode: "automatic", paused_at: null, archived_at: null }),
        ctx,
      ),
    ).resolves.toBeUndefined();
  });
  it("freio de parada continua vetando: pausado, arquivado, assistido, sumiu", async () => {
    for (const row of [
      { operation_mode: "automatic", paused_at: "2026-12-15", archived_at: null },
      { operation_mode: "automatic", paused_at: null, archived_at: "2026-12-15" },
      { operation_mode: "assisted", paused_at: null, archived_at: null },
      null,
    ]) {
      await expect(assertAgentOperationDoTurnoPg(dbCom(row), ctx)).rejects.toThrow(
        "service_boundary_stale",
      );
    }
  });
});
