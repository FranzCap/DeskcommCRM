import { describe, expect, it, vi } from "vitest";
import { aplicarSyncFralib, SyncFralibError } from "./aplicar-sync-fralib";
import type { PayloadSyncFralib } from "./tenant-config-fralib";

/**
 * SYNC FRALIB → CRM (dez/2026).
 *
 * O que estes testes provam:
 * - tenant desconhecido → 404, NADA aplicado (fail-closed);
 * - a cópia por tenant é guardada (upsert por tenant_id, com origem);
 * - schedule grava janela + dias + domingo em channel_knobs, com os dois
 *   controles separados: prospeccao_dias vem só de blocked_days e
 *   allow_sunday só de work_sunday ("responder no domingo");
 * - response_mode grava resposta_start/end (always → 0/24; same_as_outbound
 *   → janela de envio);
 * - queue grava daily_limit (cortado em 15)/followup_days no config e
 *   enabled é INTENÇÃO: true → espera com marca (nunca running direto,
 *   porta única), false → pausa do dono sem marca; payload SEM
 *   enabled NÃO muda o status;
 * - A FILA NUNCA DESLIGA SOZINHA (dez/2026): o único caminho de pausa é o
 *   botão do admin (`queue.enabled` no sync). Fila vazia, erro numa seção ou
 *   falta de cópia NÃO pausam a campanha — o auto-complete do worker é outra
 *   PR e não é tocado aqui;
 * - schedule sem canal → seção marcada sem_canal, o resto segue aplicado.
 * Sabotagem: sem o código, `aplicarSyncFralib` não existe — estes casos
 * reprovam na base.
 */

interface Chamada {
  sql: string;
  values?: unknown[];
}

function poolCom(rotear: (sql: string, values?: unknown[]) => { rows: unknown[] }) {
  const chamadas: Chamada[] = [];
  const pool = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      chamadas.push({ sql, values });
      return rotear(sql, values);
    }),
    chamadas,
  };
  return pool as unknown as Parameters<typeof aplicarSyncFralib>[0] & { chamadas: Chamada[] };
}

const payloadBase: PayloadSyncFralib = {
  tenant_id: 89,
  agent: { agent_name: "Robb", base_mode: "custom", response_mode: "same_as_outbound" },
  schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: false },
  queue: {
    enabled: true,
    daily_limit: 15,
    followup_days: 3,
    throttle_seconds: 300,
    jitter_seconds: 60,
  },
};

function rotearComDestino(
  destino: Record<string, unknown> | null,
  knobsAtuais: Record<string, unknown> | null = null,
) {
  return (sql: string) => {
    if (sql.includes("FROM public.webhook_sources")) return { rows: destino ? [destino] : [] };
    if (sql.includes("FROM public.channel_knobs") && sql.includes("SELECT"))
      return { rows: knobsAtuais ? [knobsAtuais] : [] };
    return { rows: [] };
  };
}

const destino89 = {
  organization_id: "org-89",
  fila_b2b_campaign_id: "camp-89",
  fila_b2b_channel_session_id: "chan-89",
  fila_b2b_agent_id: "agent-89",
};

describe("aplicarSyncFralib", () => {
  it("tenant desconhecido → SyncFralibError 404, nada aplicado", async () => {
    const pool = poolCom(rotearComDestino(null));
    await expect(aplicarSyncFralib(pool, payloadBase)).rejects.toBeInstanceOf(SyncFralibError);
    await expect(aplicarSyncFralib(pool, payloadBase)).rejects.toMatchObject({ status: 404 });
    expect(
      pool.chamadas.every((c) => !c.sql.includes("INSERT INTO public.fralib_tenant_settings")),
    ).toBe(true);
  });

  it("guarda a cópia e aplica janela, resposta, teto, follow-up e liga", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    const r = await aplicarSyncFralib(pool, payloadBase);
    expect(r.organizationId).toBe("org-89");
    expect(r.aplicado).toEqual({
      copia: "ok",
      janela: "ok",
      resposta: "ok",
      teto: "ok",
      followup: "ok",
      ligaDesliga: "ok",
    });
    const copia = pool.chamadas.find((c) =>
      c.sql.includes("INSERT INTO public.fralib_tenant_settings"),
    );
    expect(copia).toBeDefined();
    expect(JSON.parse(String(copia?.values?.[2]))).toMatchObject({
      tenantId: 89,
      origem: "sync_fralib",
    });
    const knobs = pool.chamadas.find((c) => c.sql.includes("INSERT INTO public.channel_knobs"));
    expect(knobs).toBeDefined();
    const sqlKnobs = knobs?.sql ?? "";
    expect(sqlKnobs).toContain("window_start_hour");
    expect(sqlKnobs).toContain("prospeccao_dias");
    expect(sqlKnobs).toContain("allow_sunday");
    expect(sqlKnobs).toContain("resposta_start_hour");
    // same_as_outbound com janela 9–18: resposta 9–18 (não 0–24).
    const valores = knobs?.values as unknown[];
    const idxRespostaInicio = sqlKnobs.indexOf("resposta_start_hour");
    expect(idxRespostaInicio).toBeGreaterThan(-1);
    expect(valores).toContain(9);
    expect(valores).toContain(18);
    // Domingo desligado: prospeccao_dias sem 0 + allow_sunday false.
    expect(valores).toContainEqual([1, 2, 3, 4, 5, 6]);
    expect(valores).toContain(false);
    const campanha = pool.chamadas.filter((c) =>
      c.sql.includes("UPDATE public.prospecting_campaigns"),
    );
    expect(campanha.some((c) => c.sql.includes("config = COALESCE"))).toBe(true);
    const patch = JSON.parse(
      String(campanha.find((c) => c.sql.includes("config = COALESCE"))?.values?.[2]),
    );
    expect(patch).toEqual({ daily_limit: 15, followup_days: 3 });
    // Intenção, nunca running direto: espera com marca para a porta.
    expect(
      campanha.some(
        (c) =>
          c.sql.includes("pausada_por_falta_de_whatsapp = true") && !c.sql.includes("'running'"),
      ),
    ).toBe(true);
  });

  it("always → resposta 0–24h", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    await aplicarSyncFralib(pool, { ...payloadBase, agent: { response_mode: "always" } });
    const knobs = pool.chamadas.find((c) => c.sql.includes("INSERT INTO public.channel_knobs"));
    const valores = knobs?.values as unknown[];
    expect(valores).toContain(0);
    expect(valores).toContain(24);
  });

  it("payload sem enabled NÃO muda o status da campanha", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    const r = await aplicarSyncFralib(pool, {
      tenant_id: 89,
      queue: { daily_limit: 20 },
    });
    expect(r.aplicado.ligaDesliga).toBe("ok");
    const status = pool.chamadas.filter(
      (c) =>
        c.sql.includes("UPDATE public.prospecting_campaigns") &&
        c.sql.includes("pausada_por_falta_de_whatsapp"),
    );
    expect(status).toHaveLength(0);
    // daily_limit velho (20) é cortado no teto único de 15.
    const patch = JSON.parse(
      String(pool.chamadas.find((c) => c.sql.includes("config = COALESCE"))?.values?.[2]),
    );
    expect(patch.daily_limit).toBe(15);
  });

  it("enabled false → pausa do dono, sem marca", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    await aplicarSyncFralib(pool, { tenant_id: 89, queue: { enabled: false } });
    const status = pool.chamadas.find(
      (c) =>
        c.sql.includes("UPDATE public.prospecting_campaigns") &&
        c.sql.includes("pausada_por_falta_de_whatsapp = false"),
    );
    expect(status).toBeDefined();
    expect(status?.sql).toContain("status = 'paused'");
  });

  it("erro numa seção NÃO pausa a campanha (só o botão do admin pausa)", async () => {
    // O insert de channel_knobs quebra no banco; o sync segue nas outras
    // seções e o status NÃO é tocado — erro nunca vira pausa.
    const pool = poolCom((sql: string) => {
      if (sql.includes("INSERT INTO public.channel_knobs")) throw new Error("banco fora do ar");
      if (sql.includes("FROM public.webhook_sources")) return { rows: [destino89] };
      if (sql.includes("FROM public.channel_knobs") && sql.includes("SELECT")) return { rows: [] };
      return { rows: [] };
    });
    const r = await aplicarSyncFralib(pool, {
      tenant_id: 89,
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: false },
      queue: { daily_limit: 20 },
    });
    expect(r.aplicado.janela).toBe("falhou");
    expect(r.aplicado.copia).toBe("ok");
    const status = pool.chamadas.filter(
      (c) => c.sql.includes("UPDATE public.prospecting_campaigns") && c.sql.includes("status"),
    );
    expect(status).toHaveLength(0);
  });

  it("domingo livre + resposta ligada: prospecção com 0 e allow_sunday true", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    await aplicarSyncFralib(pool, {
      tenant_id: 89,
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [], work_sunday: true },
    });
    const knobs = pool.chamadas.find((c) => c.sql.includes("INSERT INTO public.channel_knobs"));
    const valores = knobs?.values as unknown[];
    expect(valores).toContainEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(valores).toContain(true);
  });

  it("responder no domingo ligado + prospecção no domingo desligada (controles separados)", async () => {
    // O caso da decisão de dez/2026: domingo bloqueado para prospecção
    // (blocked_days [6]) NÃO desliga a resposta — allow_sunday true com
    // prospeccao_dias sem 0. Antes, work_sunday true vencia o bloqueio e
    // ligava o domingo na prospecção.
    const pool = poolCom(rotearComDestino(destino89));
    await aplicarSyncFralib(pool, {
      tenant_id: 89,
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: true },
    });
    const knobs = pool.chamadas.find((c) => c.sql.includes("INSERT INTO public.channel_knobs"));
    expect(knobs).toBeDefined();
    const sqlKnobs = knobs?.sql ?? "";
    const valores = knobs?.values as unknown[];
    // Mapeia coluna → valor pela lista de colunas do INSERT (o `true`
    // tem que ser o allow_sunday, não outro campo).
    const colunas = sqlKnobs
      .slice(sqlKnobs.indexOf("(") + 1, sqlKnobs.indexOf(")"))
      .split(",")
      .map((c) => c.trim());
    const porColuna = Object.fromEntries(colunas.map((c, i) => [c, valores[i]]));
    expect(porColuna["prospeccao_dias"]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(porColuna["allow_sunday"]).toBe(true);
  });

  it("responder no domingo desligado não toca a prospecção", async () => {
    const pool = poolCom(rotearComDestino(destino89));
    await aplicarSyncFralib(pool, {
      tenant_id: 89,
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: false },
    });
    const knobs = pool.chamadas.find((c) => c.sql.includes("INSERT INTO public.channel_knobs"));
    const valores = knobs?.values as unknown[];
    expect(valores).toContainEqual([1, 2, 3, 4, 5, 6]);
    expect(valores).toContain(false);
  });

  it("schedule sem canal → sem_canal, mas a cópia segue guardada", async () => {
    const pool = poolCom(rotearComDestino({ ...destino89, fila_b2b_channel_session_id: null }));
    const r = await aplicarSyncFralib(pool, payloadBase);
    expect(r.aplicado.copia).toBe("ok");
    expect(r.aplicado.janela).toBe("sem_canal");
    expect(r.aplicado.resposta).toBe("sem_canal");
  });
});
