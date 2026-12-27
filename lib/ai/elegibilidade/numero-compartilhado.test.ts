import { describe, expect, it } from "vitest";

import { vencedoraNumeroCompartilhado } from "./numero-compartilhado";

const t = (iso: string) => new Date(iso);

describe("vencedoraNumeroCompartilhado", () => {
  it("uma candidata só: ela vence", () => {
    expect(
      vencedoraNumeroCompartilhado([
        { organizationId: "central", ultimaAbordagem: null, conversaMaisAntiga: null },
      ]),
    ).toBe("central");
  });

  it("nos dois bancos: vence a última abordagem registrada", () => {
    const candidatas = [
      {
        organizationId: "central",
        ultimaAbordagem: t("2026-12-14T23:00:00Z"),
        conversaMaisAntiga: t("2026-12-14T22:00:00Z"),
      },
      {
        organizationId: "tenant6",
        ultimaAbordagem: t("2026-12-14T20:00:00Z"),
        conversaMaisAntiga: t("2026-12-10T10:00:00Z"),
      },
    ];
    expect(vencedoraNumeroCompartilhado(candidatas)).toBe("central");
    // Determinístico dos dois lados: ordem de leitura não muda o vencedor.
    expect(vencedoraNumeroCompartilhado([...candidatas].reverse())).toBe("central");
  });

  it("sem abordagem de nenhum lado: vence a conversa criada primeiro", () => {
    expect(
      vencedoraNumeroCompartilhado([
        { organizationId: "central", ultimaAbordagem: null, conversaMaisAntiga: t("2026-12-14T23:00:00Z") },
        { organizationId: "tenant6", ultimaAbordagem: null, conversaMaisAntiga: t("2026-12-10T10:00:00Z") },
      ]),
    ).toBe("tenant6");
  });

  it("abordagem de um lado só vence conversa antiga do outro", () => {
    expect(
      vencedoraNumeroCompartilhado([
        { organizationId: "central", ultimaAbordagem: t("2026-12-14T23:00:00Z"), conversaMaisAntiga: t("2026-12-14T23:00:00Z") },
        { organizationId: "tenant6", ultimaAbordagem: null, conversaMaisAntiga: t("2026-12-01T10:00:00Z") },
      ]),
    ).toBe("central");
  });
});
