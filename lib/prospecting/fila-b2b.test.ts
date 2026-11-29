import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PRIORIDADE_POR_ORIGEM,
  calcularProximoEnvioNaJanela,
  garantirMinutoESegundoDiferentes,
  gerarIdempotencyKey,
  janelaEnvioAbertaSaoPaulo,
  podeIngerirSuperadminPendente,
  redigirTelefoneParaLog,
  sortearIntervaloMensagemSegundos,
  sortearPausaLoteSegundos,
  sortearTamanhoLote,
  validarOrigemParaTenant,
} from "./fila-b2b-regras";

describe("Fila B2B unificada — regras de negócio, cadência, LGPD e sabotagem", () => {
  it("prioriza site_gerado (10) > hunter_b2b (5) > superadmin_pendente (4)", () => {
    expect(PRIORIDADE_POR_ORIGEM.site_gerado).toBe(10);
    expect(PRIORIDADE_POR_ORIGEM.hunter_b2b).toBe(5);
    expect(PRIORIDADE_POR_ORIGEM.superadmin_pendente).toBe(4);
    expect(PRIORIDADE_POR_ORIGEM.site_gerado).toBeGreaterThan(PRIORIDADE_POR_ORIGEM.hunter_b2b);
    expect(PRIORIDADE_POR_ORIGEM.hunter_b2b).toBeGreaterThan(PRIORIDADE_POR_ORIGEM.superadmin_pendente);
  });

  it("Tenant 2 aceita todas as origens; demais tenants aceitam somente site_gerado", () => {
    expect(validarOrigemParaTenant(2, "site_gerado")).toBe(true);
    expect(validarOrigemParaTenant(2, "hunter_b2b")).toBe(true);
    expect(validarOrigemParaTenant(2, "superadmin_pendente")).toBe(true);

    for (const tenant of [1, 3, 77, 84, 87]) {
      expect(validarOrigemParaTenant(tenant, "site_gerado")).toBe(true);
      expect(validarOrigemParaTenant(tenant, "hunter_b2b")).toBe(false);
      expect(validarOrigemParaTenant(tenant, "superadmin_pendente")).toBe(false);
    }
  });

  it("exclui superadmin_pendente quando pendente_wpp significa aguardando_resposta", () => {
    expect(podeIngerirSuperadminPendente("aguardando_resposta")).toBe(false);
    expect(podeIngerirSuperadminPendente("nao_contatado")).toBe(true);
  });

  it("gera idempotency_key determinística evitando duplicidade", () => {
    const k1 = gerarIdempotencyKey(2, "site_gerado", "lead-123");
    const k2 = gerarIdempotencyKey(2, "site_gerado", "lead-123");
    const k3 = gerarIdempotencyKey(2, "hunter_b2b", "lead-123");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("cadência: lote 1 = 3, lote 2+ = 2..3, jitter 180..240s em segundos, pausa 600..900s", () => {
    expect(sortearTamanhoLote(1)).toBe(3);
    expect(sortearTamanhoLote(2, () => 0)).toBe(2);
    expect(sortearTamanhoLote(2, () => 0.99)).toBe(3);

    const jMin = sortearIntervaloMensagemSegundos(() => 0);
    const jMid = sortearIntervaloMensagemSegundos(() => 0.37);
    const jMax = sortearIntervaloMensagemSegundos(() => 0.999);
    expect(jMin).toBeGreaterThan(180);
    expect(jMin).toBeLessThan(240);
    expect(jMax).toBeLessThan(240);
    expect(jMin % 60).not.toBe(0);
    expect(jMax % 60).not.toBe(0);
    expect(jMid % 60).not.toBe(0); // inclui segundos reais, não apenas minutos inteiros

    expect(sortearPausaLoteSegundos(() => 0)).toBeGreaterThan(600);
    expect(sortearPausaLoteSegundos(() => 0)).toBeLessThan(900);
    expect(sortearPausaLoteSegundos(() => 0.999)).toBeLessThan(900);
    expect(sortearPausaLoteSegundos(() => 0.999) % 60).not.toBe(0);

    const anterior = new Date("2026-11-28T13:21:36Z");
    const mesmoMinSeg = new Date("2026-11-28T13:21:36Z");
    const ajustado = garantirMinutoESegundoDiferentes(mesmoMinSeg, anterior, () => 0.42);
    expect(ajustado.getUTCMinutes()).not.toBe(anterior.getUTCMinutes());
    expect(ajustado.getUTCSeconds()).not.toBe(anterior.getUTCSeconds());
  });

  it("janela 08:00–19:00 America/Sao_Paulo seg–sáb e domingo suspenso", () => {
    // Sábado 2026-11-28 10:30 BRT = 13:30 UTC -> aberta
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-28T13:30:00Z"))).toBe(true);
    // Sábado 2026-11-28 19:05 BRT = 22:05 UTC -> fechada
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-28T22:05:00Z"))).toBe(false);
    // Domingo 2026-11-29 10:30 BRT = 13:30 UTC -> fechada (domingo suspenso)
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-29T13:30:00Z"))).toBe(false);

    // Agendamento fora da janela avança para dentro da janela
    const proximo = calcularProximoEnvioNaJanela(new Date("2026-11-28T22:05:00Z"), 200);
    expect(janelaEnvioAbertaSaoPaulo(proximo)).toBe(true);
  });

  it("redige telefone completo nos logs preservando apenas sufixo", () => {
    expect(redigirTelefoneParaLog("+5541999994165")).toBe("***4165");
    expect(redigirTelefoneParaLog(null)).toBe("***");
  });

  it("sabotagem: garante que store e migration preservam cercas críticas (SKIP LOCKED, external_id, RLS, optout)", () => {
    const store = fs.readFileSync(path.join(process.cwd(), "lib/prospecting/fila-b2b-store.ts"), "utf8");
    const migration = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261128153000_9514_fila_b2b_unificada.sql"),
      "utf8",
    );

    // Se qualquer uma dessas cercas for removida, este teste falha imediatamente
    expect(store).toContain("FOR UPDATE OF q SKIP LOCKED");
    expect(store).toContain("q.external_id IS NULL");
    expect(store).toContain("b.revoked_at IS NULL");
    expect(store).toContain("revogarBaseLegalPorOptOut");
    expect(migration).toContain("-- manifest:");
    expect(migration).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migration).toContain("tenant_id = 2 OR origin = 'site_gerado'");
  });
});
