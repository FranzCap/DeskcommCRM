import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  aplicarEventoSdrConfigAtualizada,
  parseEventoSdrConfigAtualizada,
} from "./aplicar-evento-sdr-config";

/**
 * EVENTO SDR_CONFIG_UPDATED (FraLib → CRM, parte A).
 *
 * O que estes testes provam:
 * - o parse aceita o payload agrupado (a forma do sync) e o plano (a saída
 *   do `normalize_sdr_settings`), com o alias `evento`, e normaliza os dois
 *   para a mesma cópia;
 * - `queue` (parte B) e chave desconhecida (ex.: uma `denylist` que o tenant
 *   tentasse mandar) são DESCARTADOS — nada deles chega à cópia;
 * - a aplicação guarda a cópia por tenant (upsert por `tenant_id`, origem
 *   `webhook_sdr_config`) e NUNCA escreve a flag `ativo` — nenhum evento
 *   liga o tenant sozinho;
 * - falha de escrita vira `{ ok: false }` (a rota responde 500 sem fingir
 *   que guardou).
 * Sabotagem: sem o código, `parseEventoSdrConfigAtualizada` não existe e o
 * evento cairia no fluxo de captação e criaria um lead — estes casos
 * reprovam na base.
 */

const EVENTO_BASE = {
  event: "sdr_config_updated",
  tenant_id: 89,
  settings: {
    agent: {
      agent_name: "Robb",
      base_mode: "custom",
      response_mode: "same_as_outbound",
      personality: "Direto, sem rodeio.",
      handoff_triggers: ["quero falar com uma pessoa"],
    },
    schedule: { start_hour: 9, end_hour: 18, blocked_days: [6] },
  },
  updated_at: "2026-12-04T22:00:00Z",
};

describe("parseEventoSdrConfigAtualizada", () => {
  it("aceita o payload agrupado (a forma do sync)", () => {
    const parsed = parseEventoSdrConfigAtualizada(EVENTO_BASE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evento.tenantId).toBe(89);
    expect(parsed.evento.agent?.agent_name).toBe("Robb");
    expect(parsed.evento.schedule?.start_hour).toBe(9);
    expect(parsed.evento.updatedAt).toBe("2026-12-04T22:00:00Z");
  });

  it("aceita o payload plano (a saída do normalize_sdr_settings) e normaliza", () => {
    const parsed = parseEventoSdrConfigAtualizada({
      event: "sdr_config_updated",
      tenant_id: "89",
      settings: {
        agent_name: "Robb",
        base_mode: "custom",
        personality: "Direto, sem rodeio.",
        start_hour: 9,
        end_hour: 18,
        blocked_days: [6],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evento.tenantId).toBe(89);
    expect(parsed.evento.agent?.agent_name).toBe("Robb");
    expect(parsed.evento.agent?.personality).toBe("Direto, sem rodeio.");
    expect(parsed.evento.schedule?.start_hour).toBe(9);
    expect(parsed.evento.schedule?.end_hour).toBe(18);
  });

  it("aceita o alias `evento`", () => {
    const { event: _event, ...resto } = EVENTO_BASE;
    const parsed = parseEventoSdrConfigAtualizada({ ...resto, evento: "sdr_config_updated" });
    expect(parsed.ok).toBe(true);
  });

  it("sabotagem: `queue` (parte B) é descartado — não chega à cópia", () => {
    const parsed = parseEventoSdrConfigAtualizada({
      ...EVENTO_BASE,
      settings: {
        ...EVENTO_BASE.settings,
        queue: { enabled: false, daily_limit: 1 },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect("queue" in parsed.evento).toBe(false);
  });

  it("sabotagem: chave desconhecida (`denylist`) é descartada", () => {
    const parsed = parseEventoSdrConfigAtualizada({
      ...EVENTO_BASE,
      settings: {
        ...EVENTO_BASE.settings,
        agent: { ...EVENTO_BASE.settings.agent, denylist: [] },
        denylist: ["para"],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect("denylist" in (parsed.evento.agent ?? {})).toBe(false);
  });

  it("recusa evento diferente, tenant inválido, settings ausente e fim <= início", () => {
    expect(parseEventoSdrConfigAtualizada({ ...EVENTO_BASE, event: "site_ready" })).toEqual({
      ok: false,
      motivo: "evento_diferente",
    });
    expect(parseEventoSdrConfigAtualizada({ ...EVENTO_BASE, tenant_id: 0 })).toEqual({
      ok: false,
      motivo: "tenant_id_ausente_ou_invalido",
    });
    const { settings: _settings, ...semSettings } = EVENTO_BASE;
    expect(parseEventoSdrConfigAtualizada(semSettings)).toEqual({
      ok: false,
      motivo: "settings_ausente_ou_invalido",
    });
    expect(
      parseEventoSdrConfigAtualizada({
        ...EVENTO_BASE,
        settings: { schedule: { start_hour: 18, end_hour: 9 } },
      }),
    ).toEqual({ ok: false, motivo: "end_hour_precisa_ser_maior_que_start_hour" });
    expect(
      parseEventoSdrConfigAtualizada({
        ...EVENTO_BASE,
        settings: { agent: { response_mode: "sempre" } },
      }),
    ).toEqual({ ok: false, motivo: "agent_invalido" });
  });
});

describe("aplicarEventoSdrConfigAtualizada", () => {
  function adminFake(upsert: ReturnType<typeof vi.fn>): SupabaseClient {
    return {
      from: () => ({ upsert }),
    } as unknown as SupabaseClient;
  }

  it("upsert por tenant_id, com origem webhook_sdr_config — e SEM a flag ativo", async () => {
    const upsert = vi.fn(async () => ({ data: null, error: null }));
    const parsed = parseEventoSdrConfigAtualizada(EVENTO_BASE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const resultado = await aplicarEventoSdrConfigAtualizada(adminFake(upsert), {
      organizationId: "org-1",
      tenantId: 89,
      evento: parsed.evento,
      requestId: "req-1",
    });
    expect(resultado).toEqual({ ok: true });
    expect(upsert).toHaveBeenCalledTimes(1);
    const chamada = upsert.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    const [linha, opts] = chamada;
    expect(linha.tenant_id).toBe(89);
    expect(linha.organization_id).toBe("org-1");
    expect(linha.origem).toBe("webhook_sdr_config");
    expect(opts).toEqual({ onConflict: "tenant_id" });
    // A flag NUNCA é escrita aqui: na inserção nasce `false` (default da
    // 9524) e no conflito a coluna é preservada — nenhum evento liga o
    // tenant sozinho.
    expect("ativo" in linha).toBe(false);
    const payload = linha.payload as Record<string, unknown>;
    expect(payload.tenantId).toBe(89);
    expect(payload.origem).toBe("webhook_sdr_config");
    expect((payload.agent as Record<string, unknown>).agent_name).toBe("Robb");
  });

  it("falha de escrita vira { ok: false }", async () => {
    const upsert = vi.fn(async () => ({ data: null, error: { message: "banco fora" } }));
    const parsed = parseEventoSdrConfigAtualizada(EVENTO_BASE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const resultado = await aplicarEventoSdrConfigAtualizada(adminFake(upsert), {
      organizationId: "org-1",
      tenantId: 89,
      evento: parsed.evento,
      requestId: "req-1",
    });
    expect(resultado).toEqual({ ok: false, error: "banco fora" });
  });
});
