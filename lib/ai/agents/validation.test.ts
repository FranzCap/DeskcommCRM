import { describe, expect, it } from "vitest";

import { versionCreateSchema } from "./validation";

/**
 * Regressão do botão "Salvar rascunho" travado (05/dez/2026): a v8 do agente
 * Franz SDR carrega `pipeline_ids` com o id semeado do funil "Prospeccao SDR &
 * Demonstracao" (`56490001-0000-0000-0000-000000000001`), válido para o Postgres
 * mas inválido para o `z.string().uuid()` estrito do Zod 4 (grupos 0000/0000:
 * versão 0, variante 0). O schema reprovava o payload, o `isValid` ficava
 * `false` e o botão nunca habilitava — sem nenhuma mensagem de erro, porque
 * `pipeline_ids` não tem render de erro no `AgentForm`. Mesmo precedente de
 * `uuidPostgresSchema` em `lib/prospecting/schema.ts` (commit c97d1462c,
 * 02/dez/2026 — o mesmo defeito quebrou a fila B2B).
 */
const BASE = {
  system_prompt: "Você é o atendente da loja.",
  provider: "openrouter",
  model: "auto/best-chat",
  credential_id: null,
  channel_session_id: null,
};

describe("versionCreateSchema — pipeline_ids no formato do Postgres", () => {
  it("aceita o id semeado do funil Prospeccao SDR & Demonstracao", () => {
    const r = versionCreateSchema.safeParse({
      ...BASE,
      pipeline_ids: ["56490001-0000-0000-0000-000000000001"],
    });
    expect(r.success).toBe(true);
  });

  it("continua aceitando UUID RFC 4122 válido", () => {
    const r = versionCreateSchema.safeParse({
      ...BASE,
      pipeline_ids: ["9e8dadaf-5f29-49d0-8a1b-6ae96afc3ea7"],
    });
    expect(r.success).toBe(true);
  });

  it("continua recusando o que não é UUID", () => {
    const r = versionCreateSchema.safeParse({
      ...BASE,
      pipeline_ids: ["nao-e-uuid"],
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.flatten().fieldErrors.pipeline_ids).toBeDefined();
    }
  });

  it("continua recusando UUID com grupo de tamanho errado", () => {
    const r = versionCreateSchema.safeParse({
      ...BASE,
      pipeline_ids: ["56490001-0000-0000-0000-00000000001"],
    });
    expect(r.success).toBe(false);
  });
});
