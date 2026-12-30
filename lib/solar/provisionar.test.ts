import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/ai/agents/first-publication", () => ({
  publishFirstVersion: vi.fn(async () => ({ published: true })),
}));
vi.mock("@/lib/channels/selectable", () => ({
  listSelectableChannels: vi.fn(async () => []),
}));

import { publishFirstVersion } from "@/lib/ai/agents/first-publication";
import { listSelectableChannels } from "@/lib/channels/selectable";
import {
  acenderRoboSolar,
  provisionarEmpresaSolar,
  registrarRespostasSolares,
} from "./provisionar";

type SettingsDaEmpresa = {
  solar: {
    completo: boolean;
    cidade_area?: string;
    campanha: { status: string; teto_diario: number };
  };
  branding?: Record<string, string>;
};

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const FUNIL = "33333333-3333-4333-8333-333333333333";

/** Banco falso mínimo: só as tabelas e operações que o nascimento usa. */
function bancoFalso() {
  const estado = {
    organizations: [
      {
        id: ORG,
        display_name: "Sol do Sul Energia",
        settings: {} as Record<string, unknown>,
        interface_settings: { preset: "completa" } as Record<string, unknown>,
      },
    ],
    crm_pipelines: [
      {
        id: FUNIL,
        organization_id: ORG,
        name: "Pedidos",
        slug: "pedidos",
        is_default: true,
        is_archived: false,
        settings: {} as Record<string, unknown>,
      },
    ],
    crm_stages: [
      {
        organization_id: ORG,
        pipeline_id: FUNIL,
        slug: "carrinho_abandonado",
        is_archived: false,
        position: 1000,
      },
      {
        organization_id: ORG,
        pipeline_id: FUNIL,
        slug: "pago",
        is_archived: false,
        position: 2000,
      },
    ] as Record<string, unknown>[],
    ai_agents: [] as Record<string, unknown>[],
    campaigns: [] as Record<string, unknown>[],
  };
  let seq = 0;

  function builder(tabela: keyof typeof estado) {
    const filtros: [string, unknown][] = [];
    const negativos: [string, unknown][] = [];
    let op: "select" | "insert" | "update" = "select";
    let payload: Record<string, unknown> = {};
    const linhas = () =>
      (estado[tabela] as Record<string, unknown>[]).filter(
        (l) => filtros.every(([k, v]) => l[k] === v) && negativos.every(([k, v]) => l[k] !== v),
      );
    const executar = () => {
      if (op === "insert") {
        const linha = { id: `novo-${++seq}`, ...payload };
        (estado[tabela] as Record<string, unknown>[]).push(linha);
        return { data: linha, error: null };
      }
      if (op === "update") {
        for (const l of linhas()) Object.assign(l, payload);
        return { data: linhas(), error: null };
      }
      return { data: linhas(), error: null };
    };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: Record<string, unknown>) => {
        op = "insert";
        payload = p;
        return b;
      },
      update: (p: Record<string, unknown>) => {
        op = "update";
        payload = p;
        return b;
      },
      eq: (k: string, v: unknown) => {
        filtros.push([k, v]);
        return b;
      },
      neq: (k: string, v: unknown) => {
        negativos.push([k, v]);
        return b;
      },
      is: (k: string, v: unknown) => {
        filtros.push([k, v]);
        return b;
      },
      order: () => b,
      limit: () => b,
      maybeSingle: async () => ({ data: linhas()[0] ?? null, error: null }),
      single: async () => executar(),
      then: (resolve: (v: unknown) => void) => resolve(executar()),
    };
    return b;
  }

  const admin = {
    from: (tabela: keyof typeof estado) => builder(tabela),
    rpc: async (_fn: string, args: Record<string, unknown>) => {
      const etapas = args.p_etapas as Record<string, unknown>[];
      estado.crm_stages = etapas.map((e) => ({
        organization_id: ORG,
        pipeline_id: FUNIL,
        slug: e.slug,
        name: e.nome,
        is_archived: false,
        position: e.position,
        agent_stage_hint: e.agent_stage_hint,
      }));
      const funil = estado.crm_pipelines[0]!;
      funil.name = args.p_nome as string;
      funil.slug = args.p_slug as string;
      return { data: { ok: true, etapas: etapas.length }, error: null };
    },
  };
  return { estado, admin: admin as never };
}

beforeEach(() => {
  vi.mocked(listSelectableChannels).mockResolvedValue([]);
  vi.mocked(publishFirstVersion).mockResolvedValue({ published: true });
});

describe("nascimento solar", () => {
  it("empresa nova nasce com funil, campos, robô, marca e interface — sem campanha sem número", async () => {
    const { estado, admin } = bancoFalso();
    const r = await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria Clara Souza",
    });
    expect(r.jaEstava).toBe(false);

    expect(estado.crm_pipelines[0]?.name).toBe("Leads solares");
    expect(estado.crm_stages.map((e) => e.name)).toContain("Proposta apresentada");
    expect(estado.crm_stages).toHaveLength(12);
    const campos = (estado.crm_pipelines[0]?.settings as { fields: { key: string }[] }).fields;
    expect(campos.map((c) => c.key)).toContain("consumo_kwh");
    expect(campos).toHaveLength(6);

    expect(estado.ai_agents).toHaveLength(1);
    expect(estado.ai_agents[0]?.name).toBe("Maria");
    expect(String(estado.ai_agents[0]?.system_prompt)).toContain(
      "Você é Maria, da Sol do Sul Energia",
    );
    expect(estado.ai_agents[0]?.is_default).toBe(true);

    const settings = estado.organizations[0]?.settings as unknown as SettingsDaEmpresa;
    expect(settings.solar.completo).toBe(true);
    expect(settings.solar.campanha.status).toBe("draft");
    expect(settings.solar.campanha.teto_diario).toBe(20);
    expect(settings.branding).toEqual({
      app_name: "Painel",
      accent_hex: "#ea580c",
      accent_dark_hex: "#f97316",
    });
    expect((estado.organizations[0]?.settings as { aparencia?: unknown }).aparencia).toEqual({
      template: "carbono",
    });
    expect(estado.organizations[0]?.interface_settings).toMatchObject({
      destinos: expect.arrayContaining(["/app/kanban", "/app/connections"]),
    });
    // Sem número conectado a campanha não vira linha: a tabela exige canal.
    expect(estado.campaigns).toHaveLength(0);
  });

  it("segunda vez não duplica nada e não reescreve o que o dono ajustou", async () => {
    const { estado, admin } = bancoFalso();
    await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    estado.ai_agents[0]!.name = "Nome que a dona escolheu depois";
    const r = await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    expect(r.jaEstava).toBe(true);
    expect(estado.ai_agents).toHaveLength(1);
    expect(estado.ai_agents[0]?.name).toBe("Nome que a dona escolheu depois");
    expect(estado.crm_stages).toHaveLength(12);
  });

  it("retoma nascimento interrompido sem duplicar peças já criadas", async () => {
    const { estado, admin } = bancoFalso();
    await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    // Simula a falha no meio: marcador volta a incompleto, peças ficam.
    const settings = estado.organizations[0]!.settings as unknown as SettingsDaEmpresa;
    settings.solar.completo = false;
    const r = await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Outra Pessoa",
    });
    expect(r.jaEstava).toBe(false);
    expect(estado.ai_agents).toHaveLength(1);
    expect(estado.ai_agents[0]?.name).toBe("Maria");
    const campos = (estado.crm_pipelines[0]?.settings as { fields: unknown[] }).fields;
    expect(campos).toHaveLength(6);
    expect((estado.organizations[0]!.settings as unknown as SettingsDaEmpresa).solar.completo).toBe(
      true,
    );
  });
});

describe("três respostas e acender o robô", () => {
  it("respostas atualizam marcador e robô não publicado", async () => {
    const { estado, admin } = bancoFalso();
    await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    await registrarRespostasSolares(admin, {
      organizationId: ORG,
      empresa: "Sol do Sul Energia",
      cidadeArea: "Curitiba e região metropolitana",
      nomeDoRobo: "Clara",
    });
    expect(estado.ai_agents[0]?.name).toBe("Clara");
    expect(String(estado.ai_agents[0]?.system_prompt)).toContain("Curitiba e região metropolitana");
    expect(
      (estado.organizations[0]!.settings as unknown as SettingsDaEmpresa).solar.cidade_area,
    ).toBe("Curitiba e região metropolitana");
  });

  it("respostas não apagam chaves de outras frentes dentro de settings.solar", async () => {
    const { estado, admin } = bancoFalso();
    await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    const settings = estado.organizations[0]!.settings as {
      solar: Record<string, unknown>;
    };
    settings.solar.permissoes = { enviar_proposta: "pergunta_antes" };
    await registrarRespostasSolares(admin, {
      organizationId: ORG,
      empresa: "Sol do Sul Energia",
      cidadeArea: "Curitiba",
      nomeDoRobo: "Clara",
    });
    const depois = estado.organizations[0]!.settings as { solar: Record<string, unknown> };
    expect(depois.solar.permissoes).toEqual({ enviar_proposta: "pergunta_antes" });
    expect(depois.solar.nome_do_robo).toBe("Clara");
  });

  it("empresa não-solar não é tocada pelas respostas nem pelo acender", async () => {
    const { estado, admin } = bancoFalso();
    await registrarRespostasSolares(admin, {
      organizationId: ORG,
      empresa: "Loja",
      cidadeArea: "X",
      nomeDoRobo: "Y",
    });
    const r = await acenderRoboSolar(admin, { organizationId: ORG, userId: USER });
    expect(r.solar).toBe(false);
    expect(estado.ai_agents).toHaveLength(0);
  });

  it("conectou: publica o robô e a campanha nasce em rascunho com teto/janela, uma vez só", async () => {
    const { estado, admin } = bancoFalso();
    await provisionarEmpresaSolar(admin, {
      organizationId: ORG,
      userId: USER,
      nomeCompleto: "Maria",
    });
    vi.mocked(listSelectableChannels).mockResolvedValue([{ id: "canal-1" } as never]);
    const r1 = await acenderRoboSolar(admin, { organizationId: ORG, userId: USER });
    expect(r1.solar).toBe(true);
    expect(r1.publicacao).toEqual({ published: true });
    expect(estado.campaigns).toHaveLength(1);
    expect(estado.campaigns[0]).toMatchObject({
      status: "draft",
      channel_session_id: "canal-1",
      teto_diario: 20,
      janela_inicio_hora: 8,
      janela_fim_hora: 20,
    });
    expect(String(estado.campaigns[0]?.message_body)).toContain("Sol do Sul Energia");
    expect(String(estado.campaigns[0]?.message_body)).not.toContain("{{");
    await acenderRoboSolar(admin, { organizationId: ORG, userId: USER });
    expect(estado.campaigns).toHaveLength(1);
  });
});
