import { describe, expect, it } from "vitest";

import { ligarCampanhaPelaPorta, motivoParaNaoLigar } from "./porta-da-campanha";

/**
 * PORTA ÚNICA DE LIGAR CAMPANHA (dono, 28/dez/2026): arquivado nunca
 * passa, número compartilhado nunca roda, pausa do dono (sem marca)
 * nunca é desfeita pelo tick.
 */
function banco(linha: Record<string, unknown> | null, liga = true) {
  const sqls: string[] = [];
  return {
    sqls,
    query: async (sql: string) => {
      sqls.push(sql);
      if (sql.includes("numero_compartilhado")) return { rows: linha ? [linha] : [] };
      if (sql.includes("set status='running',")) return { rows: liga ? [{ id: "c1" }] : [] };
      throw new Error(`SQL não previsto: ${sql.slice(0, 80)}`);
    },
  } as never;
}

const base = {
  config: {},
  channel_session_id: "s1",
  canal_status: "WORKING",
  canal_arquivado: false,
  canal_telefone: "5511999991143",
  numero_compartilhado: false,
  outro_running: false,
};

describe("motivoParaNaoLigar", () => {
  it("canal de pé com número próprio: pode ligar", async () => {
    expect(await motivoParaNaoLigar(banco(base), "org", "c1")).toBeNull();
  });

  it("canal arquivado nunca passa, mesmo WORKING", async () => {
    expect(await motivoParaNaoLigar(banco({ ...base, canal_arquivado: true }), "org", "c1")).toBe(
      "canal_arquivado",
    );
  });

  it("sessão morta antiga de outra conta não conta como compartilhada (tenant 6, 31/dez)", async () => {
    const db = banco(base) as unknown as { sqls: string[] };
    expect(await motivoParaNaoLigar(db as never, "org", "c1")).toBeNull();
    // Só sessão VIVA da outra conta barra: FAILED/STOPPED antiga do mesmo
    // número (9684, morta desde 14/dez) travava o tenant 6 sem abordagem.
    expect(db.sqls[0]).toContain(
      "outra.status in ('WORKING', 'STARTING', 'SCAN_QR_CODE')",
    );
  });

  it("número compartilhado com outra organização não roda (tenant 6)", async () => {
    expect(
      await motivoParaNaoLigar(banco({ ...base, numero_compartilhado: true }), "org", "c1"),
    ).toBe("numero_compartilhado");
  });

  it("fora do ar, sem telefone, ocupado e arquivada barram nomeados", async () => {
    expect(await motivoParaNaoLigar(banco({ ...base, canal_status: "FAILED" }), "org", "c1")).toBe(
      "canal_nao_working",
    );
    expect(await motivoParaNaoLigar(banco({ ...base, canal_telefone: null }), "org", "c1")).toBe(
      "canal_sem_telefone",
    );
    expect(await motivoParaNaoLigar(banco({ ...base, outro_running: true }), "org", "c1")).toBe(
      "canal_ocupado",
    );
    expect(
      await motivoParaNaoLigar(
        banco({ ...base, config: { arquivada_em: "2026-12-28" } }),
        "org",
        "c1",
      ),
    ).toBe("campanha_arquivada");
  });
});

describe("ligarCampanhaPelaPorta", () => {
  it("tick exige marca: pausa do dono não liga", async () => {
    const db = banco(base, false);
    const r = await ligarCampanhaPelaPorta(db, "org", "c1", { exigirMarca: true });
    expect(r).toEqual({ ligou: false, motivo: "pausa_do_dono" });
  });

  it("com marca e canal de pé: liga e limpa as marcas", async () => {
    const db = banco(base, true) as unknown as { sqls: string[] };
    const r = await ligarCampanhaPelaPorta(db as never, "org", "c1", { exigirMarca: true });
    expect(r.ligou).toBe(true);
    expect(db.sqls.some((s) => s.includes("pausada_por_falta_de_whatsapp=false"))).toBe(true);
  });
});
