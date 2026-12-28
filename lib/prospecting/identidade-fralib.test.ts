import { describe, expect, it } from "vitest";
import {
  extrairLeadIdDoExternalId,
  resolverIdentidadeFralib,
} from "./identidade-fralib";

const LEAD = "2f02a1ba-c1fe-4045-adc2-9df02d7207c0";

describe("identidade do lead FraLib no nascimento", () => {
  it("external_id fralib_lead_<uuid> deriva o fralib_lead_id", () => {
    expect(
      resolverIdentidadeFralib({ externalId: `fralib_lead_${LEAD}` }),
    ).toEqual({
      ok: true,
      identidade: { fralibLeadId: LEAD, externalId: `fralib_lead_${LEAD}` },
    });
  });

  it("fralib_lead_id sozinho deriva o external_id", () => {
    expect(resolverIdentidadeFralib({ fralibLeadId: LEAD })).toEqual({
      ok: true,
      identidade: { fralibLeadId: LEAD, externalId: `fralib_lead_${LEAD}` },
    });
  });

  it("as duas marcas iguais resolvem; divergentes recusam", () => {
    expect(
      resolverIdentidadeFralib({
        externalId: `fralib_lead_${LEAD}`,
        fralibLeadId: LEAD,
      }).ok,
    ).toBe(true);
    expect(
      resolverIdentidadeFralib({
        externalId: `fralib_lead_${LEAD}`,
        fralibLeadId: "outro-lead",
      }),
    ).toEqual({ ok: false, motivo: "identidade_lead_divergente" });
  });

  it("sem marca nenhuma não inventa identidade", () => {
    expect(resolverIdentidadeFralib({ externalId: "ext-1" })).toEqual({
      ok: true,
      identidade: null,
    });
    expect(resolverIdentidadeFralib({})).toEqual({
      ok: true,
      identidade: null,
    });
  });

  it("external_id do evento de falha não é identidade de card", () => {
    expect(extrairLeadIdDoExternalId(`fralib_lead_${LEAD}_falha_job-1`)).toBeNull();
  });
});
