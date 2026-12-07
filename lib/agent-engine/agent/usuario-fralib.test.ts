import { describe, expect, it, vi } from "vitest";

import { ehUsuarioFralib, normalizarTelefoneParaEspelho } from "./usuario-fralib";

/**
 * O ESPELHO DE USUÁRIOS DA FRALIB — QUEM É USUÁRIO, PELO TELEFONE (regra do 92).
 *
 * A FraLib guarda o telefone DDD + número, só dígitos, sem DDI — em dois
 * formatos: o novo (11 dígitos) e o antigo, sem o nono dígito (10 dígitos).
 * A normalização é o que casa os dois lados na forma canônica (DDD + 9
 * dígitos): o móvel antigo ganha o `9` — é a mesma linha — e o fixo não
 * ganha, porque fixo não mudou. O que NÃO casa (sem DDD, DDI que não é 55)
 * é decisão deliberada, não descuido.
 */

describe("normalizarTelefoneParaEspelho", () => {
  it("tira o DDI 55 do contato do CRM e casa com o cadastro da FraLib", () => {
    expect(normalizarTelefoneParaEspelho("+5551999675737")).toBe("51999675737");
    expect(normalizarTelefoneParaEspelho("5513991159091")).toBe("13991159091");
  });

  it("o móvel antigo sem o nono dígito ganha o 9 — é a mesma linha", () => {
    // O cadastro do Rudinei (82) tem 10 dígitos; o WhatsApp dele tem 11.
    expect(normalizarTelefoneParaEspelho("5199675737")).toBe("51999675737");
    expect(normalizarTelefoneParaEspelho("(51) 99675-737")).toBe("51999675737");
    expect(normalizarTelefoneParaEspelho("+555199675737")).toBe("51999675737");
  });

  it("o fixo NÃO ganha o 9 — completar ali casaria a linha errada", () => {
    expect(normalizarTelefoneParaEspelho("+555133334444")).toBe("5133334444");
    expect(normalizarTelefoneParaEspelho("5133334444")).toBe("5133334444");
  });

  it("sem telefone, telefone curto ou sem DDD não normaliza — nunca inventa match", () => {
    expect(normalizarTelefoneParaEspelho(null)).toBeNull();
    expect(normalizarTelefoneParaEspelho(undefined)).toBeNull();
    expect(normalizarTelefoneParaEspelho("")).toBeNull();
    expect(normalizarTelefoneParaEspelho("123")).toBeNull();
    expect(normalizarTelefoneParaEspelho("999675737")).toBeNull();
    expect(normalizarTelefoneParaEspelho("155199675737")).toBeNull();
  });
});

/** Dublê de pool que responde às duas leituras do degrau, por SQL. */
function poolFake(opcoes: {
  telefoneDoContato?: string | null;
  tenantNoEspelho?: number | null;
  erro?: Error | null;
}) {
  const query = vi.fn(async (sql: string) => {
    if (opcoes.erro) throw opcoes.erro;
    if (sql.includes("from contacts")) {
      return { rows: [{ phone_number: opcoes.telefoneDoContato ?? null }] };
    }
    if (sql.includes("from fralib_usuarios_espelho")) {
      return {
        rows: opcoes.tenantNoEspelho === null || opcoes.tenantNoEspelho === undefined
          ? []
          : [{ tenant_id: opcoes.tenantNoEspelho }],
      };
    }
    throw new Error(`SQL não previsto: ${sql}`);
  });
  return { query };
}

describe("ehUsuarioFralib", () => {
  it("o telefone do contato no espelho devolve o tenant da FraLib", async () => {
    const pool = poolFake({ telefoneDoContato: "+5551999675737", tenantNoEspelho: 82 });

    const tenant = await ehUsuarioFralib(pool as never, "org-92", "lead-1");

    expect(tenant).toBe(82);
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("from fralib_usuarios_espelho"),
      ["51999675737"],
    );
  });

  it("telefone fora do espelho é lead — null, e o turno segue pela régua normal", async () => {
    const pool = poolFake({ telefoneDoContato: "+5588992732014", tenantNoEspelho: null });

    expect(await ehUsuarioFralib(pool as never, "org-92", "lead-1")).toBeNull();
  });

  it("contato sem telefone nem consulta o espelho", async () => {
    const pool = poolFake({ telefoneDoContato: null, tenantNoEspelho: 82 });

    expect(await ehUsuarioFralib(pool as never, "org-92", "lead-1")).toBeNull();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it("erro de leitura não derruba o turno — null, falha aberta", async () => {
    const pool = poolFake({
      telefoneDoContato: "+5551999675737",
      erro: new Error("banco fora do ar"),
    });

    expect(await ehUsuarioFralib(pool as never, "org-92", "lead-1")).toBeNull();
  });

  it("a leitura do contato é escopada pela org — nunca casa telefone de outra org", async () => {
    const pool = poolFake({ telefoneDoContato: "+5551999675737", tenantNoEspelho: 82 });

    await ehUsuarioFralib(pool as never, "org-92", "lead-1");

    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("organization_id = $1"),
      ["org-92", "lead-1"],
    );
  });
});
