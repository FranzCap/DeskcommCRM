import { describe, expect, it } from "vitest";

import {
  canalLeadSite,
  cardProvaLeadSite,
  exigeLeadSite,
  itemDaFilaProvaLeadSite,
  organizacaoTenantSdr,
} from "./lead-site";

describe("lead/site — prova estrita", () => {
  it("tenant SDR exige mesmo com gate aberto; central não", () => {
    expect(organizacaoTenantSdr("fralib-tenant-104")).toBe(true);
    expect(organizacaoTenantSdr("fralib-saas")).toBe(false);
    expect(exigeLeadSite("fralib-tenant-104", { ai_gate: "open" })).toBe(true);
    expect(exigeLeadSite("fralib-saas", { ai_gate: "open" })).toBe(false);
    expect(canalLeadSite({ ai_gate_mode: "lead_site" })).toBe(true);
  });

  it("fila pendente/enviada com identidade e site prova; sem site ou cancelada não", () => {
    const item = {
      tenant_id: 104,
      lead_id: "123",
      site_url: "https://app.seunegociofralib.site/sites/104/empresa/",
      status: "pending",
    };
    expect(itemDaFilaProvaLeadSite(item, "fralib-tenant-104")).toBe(true);
    expect(itemDaFilaProvaLeadSite({ ...item, status: "sent" }, "fralib-tenant-104")).toBe(true);
    expect(itemDaFilaProvaLeadSite({ ...item, site_url: "" }, "fralib-tenant-104")).toBe(false);
    expect(itemDaFilaProvaLeadSite({ ...item, status: "cancelled" }, "fralib-tenant-104")).toBe(
      false,
    );
    expect(itemDaFilaProvaLeadSite(item, "fralib-tenant-105")).toBe(false);
  });

  it("card com identidade FraLib e site prova; card comum não", () => {
    expect(
      cardProvaLeadSite(
        {
          external_id: "fralib_lead_123",
          custom_fields: { tenant_id: 104, site_url: "https://exemplo.test/site" },
        },
        "fralib-tenant-104",
      ),
    ).toBe(true);
    expect(
      cardProvaLeadSite(
        { external_id: "outro_123", custom_fields: { site_url: "https://exemplo.test" } },
        "fralib-tenant-104",
      ),
    ).toBe(false);
    expect(
      cardProvaLeadSite(
        { external_id: "fralib_lead_123", custom_fields: { tenant_id: 105, site_url: "x" } },
        "fralib-tenant-104",
      ),
    ).toBe(false);
  });
});
