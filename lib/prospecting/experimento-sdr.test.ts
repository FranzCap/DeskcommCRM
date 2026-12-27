import { describe, it, expect } from "vitest";
import {
  agenteDoEnqueue,
  agenteDoTick,
  lerExperimentoSdr,
  varianteDoContato,
  varianteDoPrompt,
} from "./experimento-sdr";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const exp = { ativo: true, agentIdB: B, pctB: 50 };

describe("experimento SDR A/B", () => {
  it("lê config e ignora inválida", () => {
    expect(lerExperimentoSdr({ experimento_sdr: { ativo: true, agent_id_b: B, pct_b: 50 } })).toEqual(exp);
    expect(lerExperimentoSdr({})).toBeNull();
    expect(lerExperimentoSdr({ experimento_sdr: { ativo: true } })).toBeNull();
  });

  it("alocação estável por contato e equilibrada", () => {
    const v1 = varianteDoContato({ organizationId: "org1", contactId: "c1", leadId: "l1", pctB: 50 });
    const v2 = varianteDoContato({ organizationId: "org1", contactId: "c1", leadId: "l1", pctB: 50 });
    expect(v1).toBe(v2);
    let b = 0;
    for (let i = 0; i < 1000; i++)
      if (varianteDoContato({ organizationId: "org1", contactId: `c${i}`, leadId: `l${i}`, pctB: 50 }) === "B") b++;
    expect(b).toBeGreaterThan(400);
    expect(b).toBeLessThan(600);
    expect(varianteDoContato({ organizationId: "org1", contactId: "c1", leadId: "l1", pctB: 0 })).toBe("A");
    expect(varianteDoContato({ organizationId: "org1", contactId: "c1", leadId: "l1", pctB: 100 })).toBe("B");
  });

  it("enqueue: só site_gerado inicial sorteia; follow-up herda; fora do teste fica A", () => {
    const inicial = agenteDoEnqueue({
      agenteResolvido: A, experimento: exp, organizationId: "org1", contactId: "c1", leadId: "l1",
      origin: "site_gerado", finalidade: "abordagem_inicial",
    });
    expect([A, B]).toContain(inicial.agentId);
    expect(inicial.variante).toBe(inicial.agentId === B ? "B" : "A");
    const followB = agenteDoEnqueue({
      agenteResolvido: A, experimento: exp, organizationId: "org1", contactId: "c1", leadId: "l1",
      origin: "site_gerado", finalidade: "followup", agenteInformado: B,
    });
    expect(followB).toEqual({ agentId: B, variante: "B" });
    const hunter = agenteDoEnqueue({
      agenteResolvido: A, experimento: exp, organizationId: "org1", contactId: "c1", leadId: "l1",
      origin: "hunter_b2b", finalidade: "abordagem_inicial",
    });
    expect(hunter).toEqual({ agentId: A, variante: null });
    const desligado = agenteDoEnqueue({
      agenteResolvido: A, experimento: { ...exp, ativo: false }, organizationId: "org1", contactId: "c1", leadId: "l1",
      origin: "site_gerado", finalidade: "abordagem_inicial",
    });
    expect(desligado.agentId).toBe(A);
  });

  it("tick respeita A/B gravado e cura agente inválido", () => {
    expect(agenteDoTick({ agenteResolvido: A, experimento: exp, agenteGravado: B })).toBe(B);
    expect(agenteDoTick({ agenteResolvido: A, experimento: exp, agenteGravado: A })).toBe(A);
    expect(agenteDoTick({ agenteResolvido: A, experimento: exp, agenteGravado: "outro" })).toBe(A);
    expect(agenteDoTick({ agenteResolvido: A, experimento: null, agenteGravado: B })).toBe(A);
  });

  it("variante pelo marcador do prompt", () => {
    expect(varianteDoPrompt("EXPERIMENTO B — DECISAO SEM RISCO ...")).toBe("B");
    expect(varianteDoPrompt("prompt A normal")).toBe("A");
    expect(varianteDoPrompt(null)).toBe("A");
  });
});
