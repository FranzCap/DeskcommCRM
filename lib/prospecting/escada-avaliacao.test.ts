import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  avaliarEscadaDaOrganizacao,
  fixarPassoDaEscada,
  liberarPassoDaEscada,
} from "./escada-avaliacao";
import { somarDias, somarDiasDeEnvio } from "./escada-limites";

/**
 * A ESCADA NO TICK — o que muda no envio (peça 8).
 *
 * Cada caso roda `avaliarEscadaDaOrganizacao` de verdade, com o banco
 * dublado. O que estes testes provam:
 *  1. sem fonte de fila / sem linha da escada / passo fixado → nada é feito;
 *  2. o clamp traz o `daily_limit` da campanha de volta ao teto do passo —
 *     mas nunca sobe por cima do valor menor do operador;
 *  3. falha de entrega > 20% no dia desce 1 passo na hora (com trava de 7 dias);
 *  4. 2+ STOPs no dia desce 1 passo; sessão FAILED volta ao passo 0;
 *  5. a 2ª descida em 30 dias volta ao passo 0 com trava de 30 dias;
 *  6. a avaliação diária conta dias saudáveis e sobe quando tudo passa;
 *  7. sem demanda, não sobe — mesmo com os dias saudáveis;
 *  8. o dia ruim que o tick do dia não pegou desce no backstop da avaliação diária;
 *  9. fixar/liberar o passo manualmente.
 *
 * Segunda-feira 10h SP: dentro da janela (08–19h seg–sáb).
 * Terça 2026-12-08 10h SP: ontem (segunda 07) é o último dia fechado.
 */
const SEGUNDA = new Date("2026-12-07T13:00:00Z"); // 10h SP
const TERCA = new Date("2026-12-08T13:00:00Z"); // 10h SP

interface FixtureDia {
  enviados: number;
  falhas: number;
  stops: number;
  respostas: number;
}

const mocks = vi.hoisted(() => ({
  /** Fonte de fila da org (null = org sem vínculo FraLib). */
  fonte: { tenantId: 2, campaignId: "camp-1", channelSessionId: "chan-1" } as {
    tenantId: number;
    campaignId: string | null;
    channelSessionId: string | null;
  } | null,
  /** Linha da escada (null = tenant sem linha). */
  linha: null as Record<string, unknown> | null,
  /** `daily_limit` atual da campanha (null = sem chave → o tick usa 10). */
  dailyLimit: null as number | null,
  /** Fixture do dia corrente (hoje) e por dia (YYYY-MM-DD). */
  hoje: "2026-12-07",
  porDia: {} as Record<string, FixtureDia>,
  /** STOPs nos últimos 7 dias (para o gatilho semanal). */
  stopsSemana: 0,
  /** Sessão do canal. */
  sessaoStatus: "WORKING",
  sessaoMudouEm: null as string | null,
  /** `number_activated_at` (null = sem linha → idade 0). */
  numberActivatedAt: "2026-11-23T00:00:00Z" as string | null,
  backlog: false,
  descidas30d: 0,
  descidaHoje: false,
  /** toda query registrada: [sql, values] */
  chamadas: [] as Array<{ sql: string; values?: unknown[] }>,
}));

function linhaBase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organization_id: "org-1",
    tenant_id: 2,
    passo: 0,
    teto_aplicado: 5,
    teto_direito_adquirido: null,
    dias_saudaveis: 0,
    dias_medidos: 0,
    dias_no_teto: 0,
    respostas_no_passo: 0,
    enviados_no_passo: 0,
    taxa_resposta_passo_anterior: null,
    entrou_no_passo_em: "2026-12-07",
    trava_subida_ate: null,
    fixado_manualmente: false,
    ultima_avaliacao_em: "2026-12-07",
    ...overrides,
  };
}

function diaBase(overrides: Partial<FixtureDia> = {}): FixtureDia {
  return { enviados: 0, falhas: 0, stops: 0, respostas: 0, ...overrides };
}

function fixtureDoDia(dia: string): FixtureDia {
  return mocks.porDia[dia] ?? diaBase();
}

function rotear(sql: string, values?: unknown[]): { rows: unknown[]; rowCount?: number } {
  mocks.chamadas.push({ sql, values });
  const s = String(sql);
  const v = values ?? [];
  if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
  // Evento da escada.
  if (s.includes("INSERT INTO public.prospecting_escada_eventos")) return { rows: [] };
  // Troca de passo (UPDATE ... RETURNING passo): casa 1 linha, senão a troca aborta.
  if (s.includes("UPDATE public.prospecting_escada") && s.includes("SET passo = $3"))
    return { rows: [{ passo: 1 }], rowCount: 1 };
  if (s.includes("UPDATE public.prospecting_escada")) return { rows: [], rowCount: 1 };
  if (s.includes("UPDATE public.prospecting_campaigns")) return { rows: [], rowCount: 1 };
  // Descidas recentes / descida de hoje.
  if (s.includes("FROM public.prospecting_escada_eventos") && s.includes("30 days"))
    return { rows: [{ total: mocks.descidas30d }] };
  if (s.includes("FROM public.prospecting_escada_eventos"))
    return { rows: [{ tem: mocks.descidaHoje }] };
  // Falhas de entrega do dia (o dia vem em $3).
  if (s.includes("FROM public.prospecting_queue_events"))
    return { rows: [{ total: fixtureDoDia(String(v[2])).falhas }] };
  // Enviados do dia (o dia vem em $3).
  if (s.includes("FROM public.prospecting_queue_items") && s.includes("status = 'sent'"))
    return { rows: [{ total: fixtureDoDia(String(v[2])).enviados }] };
  // STOPs: 3 params = contarStops (semana quando o início é hoje-6); 2 params = hoje até agora.
  if (s.includes("FROM public.contacts") && s.includes("stop_keyword")) {
    if (v.length === 3 && String(v[1]) === somarDias(mocks.hoje, -6))
      return { rows: [{ total: mocks.stopsSemana }] };
    return { rows: [{ total: fixtureDoDia(String(v[1])).stops }] };
  }
  // Respostas do dia (o dia vem em $2).
  if (s.includes("FROM public.conversations") && s.includes("last_inbound_at"))
    return { rows: [{ total: fixtureDoDia(String(v[1])).respostas }] };
  // Backlog.
  if (s.includes("SELECT EXISTS(") && s.includes("status = 'pending'"))
    return { rows: [{ tem: mocks.backlog }] };
  // Sessão do canal.
  if (s.includes("FROM public.channel_sessions"))
    return {
      rows: [
        {
          status: mocks.sessaoStatus,
          last_status_change_at: mocks.sessaoMudouEm,
        },
      ],
    };
  // Idade do número.
  if (s.includes("FROM public.organizations o"))
    return { rows: [{ number_activated_at: mocks.numberActivatedAt }] };
  // Fonte de fila.
  if (s.includes("FROM public.webhook_sources"))
    return {
      rows: mocks.fonte
        ? [
            {
              fila_b2b_tenant_id: mocks.fonte.tenantId,
              fila_b2b_campaign_id: mocks.fonte.campaignId,
              fila_b2b_channel_session_id: mocks.fonte.channelSessionId,
            },
          ]
        : [],
    };
  // Linha da escada.
  if (s.startsWith("SELECT") && s.includes("FROM public.prospecting_escada"))
    return { rows: mocks.linha ? [mocks.linha] : [] };
  // `daily_limit` da campanha.
  if (s.includes("FROM public.prospecting_campaigns") && s.includes("daily_limit"))
    return {
      rows: [{ daily_limit: mocks.dailyLimit === null ? null : String(mocks.dailyLimit) }],
    };
  throw new Error(`SQL não previsto no dublê: ${s.slice(0, 90)}`);
}

function fakePool(): unknown {
  const query = vi.fn(async (sql: string, values?: unknown[]) => rotear(sql, values));
  const connect = vi.fn(async () => ({ query, release: () => {} }));
  return { query, connect };
}

function chamadasCom(fragmento: string): Array<{ sql: string; values?: unknown[] }> {
  return mocks.chamadas.filter((c) => c.sql.includes(fragmento));
}

beforeEach(() => {
  mocks.fonte = { tenantId: 2, campaignId: "camp-1", channelSessionId: "chan-1" };
  mocks.linha = linhaBase();
  mocks.dailyLimit = null;
  mocks.hoje = "2026-12-07";
  mocks.porDia = { "2026-12-07": diaBase() };
  mocks.stopsSemana = 0;
  mocks.sessaoStatus = "WORKING";
  mocks.sessaoMudouEm = null;
  mocks.numberActivatedAt = "2026-11-23T00:00:00Z";
  mocks.backlog = false;
  mocks.descidas30d = 0;
  mocks.descidaHoje = false;
  mocks.chamadas = [];
});

describe("avaliarEscadaDaOrganizacao — quando não há o que avaliar", () => {
  it("sem fonte de fila a org não é avaliada e nada é escrito", async () => {
    mocks.fonte = null;

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res).toEqual({ avaliada: false, motivo: "sem_fonte_de_fila" });
    expect(chamadasCom("UPDATE")).toHaveLength(0);
    expect(chamadasCom("INSERT")).toHaveLength(0);
  });

  it("sem linha da escada o tenant não é avaliado (org fora da FraLib não muda)", async () => {
    mocks.linha = null;

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res).toEqual({ avaliada: false, motivo: "sem_estado_da_escada", tenantId: 2 });
    expect(chamadasCom("UPDATE")).toHaveLength(0);
  });

  it("passo fixado manualmente: a escada pula o tenant sem escrever nada", async () => {
    mocks.linha = linhaBase({ fixado_manualmente: true, passo: 2, teto_aplicado: 25 });
    mocks.dailyLimit = 50; // mesmo acima do teto, o dono manda — sem clamp

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res).toEqual({ avaliada: false, motivo: "passo_fixado_manualmente", tenantId: 2 });
    expect(chamadasCom("UPDATE")).toHaveLength(0);
    expect(chamadasCom("INSERT")).toHaveLength(0);
  });
});

describe("o clamp do teto da campanha", () => {
  it("daily_limit acima do teto do passo volta ao teto, com evento", async () => {
    mocks.linha = linhaBase({ passo: 1, teto_aplicado: 13, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 30;

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("clamp");
    expect(res.passo).toBe(1);
    expect(res.teto).toBe(13);
    const updates = chamadasCom("UPDATE public.prospecting_campaigns");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values?.[2]).toBe(13);
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos).toHaveLength(1);
    expect(eventos[0]?.values?.[2]).toBe("clamp");
  });

  it("valor menor do operador fica — a escada nunca sobe por cima dele", async () => {
    mocks.linha = linhaBase({ passo: 1, teto_aplicado: 13, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 5;

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("nenhuma");
    expect(chamadasCom("UPDATE public.prospecting_campaigns")).toHaveLength(0);
  });
});

describe("a descida intradiária", () => {
  it("falha de entrega acima de 20% no dia desce 1 passo, com trava de 7 dias de envio", async () => {
    mocks.linha = linhaBase({
      passo: 2,
      teto_aplicado: 25,
      ultima_avaliacao_em: "2026-12-07",
    });
    mocks.dailyLimit = 25;
    mocks.porDia = { "2026-12-07": diaBase({ enviados: 7, falhas: 3 }) }; // 30%

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("descida");
    expect(res.passo).toBe(1);
    expect(res.teto).toBe(13);
    const troca = chamadasCom("SET passo = $3");
    expect(troca).toHaveLength(1);
    expect(troca[0]?.values?.[2]).toBe(1); // para_passo
    expect(troca[0]?.values?.[3]).toBe(13); // para_teto
    expect(troca[0]?.values?.[6]).toBe(somarDiasDeEnvio("2026-12-07", 7)); // trava
    const campanha = chamadasCom("UPDATE public.prospecting_campaigns");
    expect(campanha[0]?.values?.[2]).toBe(13);
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[2]).toBe("descida");
    expect(eventos[0]?.values?.[7]).toBe("falha_entrega_maior_20_porcento");
  });

  it("2+ STOPs no dia desce 1 passo", async () => {
    mocks.linha = linhaBase({ passo: 1, teto_aplicado: 13, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 13;
    mocks.porDia = { "2026-12-07": diaBase({ enviados: 5, stops: 2 }) };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("descida");
    expect(res.passo).toBe(0);
    expect(res.teto).toBe(5);
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[7]).toBe("stops_2_mais_no_dia");
  });

  it("sessão FAILED volta ao passo 0 com trava de 30 dias de envio", async () => {
    mocks.linha = linhaBase({ passo: 2, teto_aplicado: 25, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 25;
    mocks.sessaoStatus = "FAILED";
    mocks.sessaoMudouEm = "2026-12-07T10:00:00Z";

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("descida");
    expect(res.passo).toBe(0);
    expect(res.teto).toBe(5);
    const troca = chamadasCom("SET passo = $3");
    expect(troca[0]?.values?.[6]).toBe(somarDiasDeEnvio("2026-12-07", 30));
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[7]).toBe("sessao_restrita");
  });

  it("a 2ª descida em 30 dias volta ao passo 0", async () => {
    mocks.linha = linhaBase({ passo: 2, teto_aplicado: 25, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 25;
    mocks.descidas30d = 1;
    mocks.porDia = { "2026-12-07": diaBase({ enviados: 7, falhas: 3 }) };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("descida");
    expect(res.passo).toBe(0);
    const troca = chamadasCom("SET passo = $3");
    expect(troca[0]?.values?.[6]).toBe(somarDiasDeEnvio("2026-12-07", 30));
  });

  it("no máximo 1 descida por dia: já desceu hoje, não desce de novo", async () => {
    mocks.linha = linhaBase({ passo: 2, teto_aplicado: 25, ultima_avaliacao_em: "2026-12-07" });
    mocks.dailyLimit = 25;
    mocks.descidaHoje = true;
    mocks.porDia = { "2026-12-07": diaBase({ enviados: 7, falhas: 3 }) };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", SEGUNDA, "req-1");

    expect(res.acao).toBe("nenhuma");
    expect(chamadasCom("SET passo = $3")).toHaveLength(0);
  });
});

describe("a avaliação diária e a subida", () => {
  it("dia saudável soma 1 dia — sem subir antes dos 4 mínimos", async () => {
    mocks.hoje = "2026-12-08";
    mocks.linha = linhaBase({
      passo: 0,
      teto_aplicado: 5,
      dias_saudaveis: 0,
      dias_medidos: 0,
      dias_no_teto: 0,
      entrou_no_passo_em: "2026-12-06",
      ultima_avaliacao_em: "2026-12-06",
    });
    mocks.dailyLimit = 5;
    mocks.porDia = {
      "2026-12-07": diaBase({ enviados: 5, respostas: 2 }),
      "2026-12-08": diaBase(),
    };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", TERCA, "req-1");

    expect(res.acao).toBe("nenhuma");
    expect(res.detalhe?.motivos_sem_subida as string[]).toContain("dias_saudaveis_1_menor_que_4");
    const contadores = chamadasCom("SET dias_saudaveis = $3");
    expect(contadores).toHaveLength(1);
    expect(contadores[0]?.values?.[2]).toBe(1); // dias_saudaveis
    expect(contadores[0]?.values?.[3]).toBe(1); // dias_medidos
    expect(contadores[0]?.values?.[4]).toBe(1); // dias_no_teto (5 enviados = teto)
    expect(contadores[0]?.values?.[5]).toBe(2); // respostas_no_passo
    expect(contadores[0]?.values?.[6]).toBe(5); // enviados_no_passo
    expect(contadores[0]?.values?.[7]).toBe("2026-12-07"); // ultima_avaliacao_em
  });

  it("4º dia saudável com demanda e idade sobe ao passo 1 (5 → 13)", async () => {
    mocks.hoje = "2026-12-08";
    mocks.linha = linhaBase({
      passo: 0,
      teto_aplicado: 5,
      dias_saudaveis: 3,
      dias_medidos: 3,
      dias_no_teto: 3,
      respostas_no_passo: 6,
      enviados_no_passo: 15,
      taxa_resposta_passo_anterior: 0.4,
      entrou_no_passo_em: "2026-12-04",
      ultima_avaliacao_em: "2026-12-06",
    });
    mocks.dailyLimit = 5;
    mocks.porDia = {
      "2026-12-07": diaBase({ enviados: 5, respostas: 2 }),
      "2026-12-08": diaBase(),
    };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", TERCA, "req-1");

    expect(res.acao).toBe("subida");
    expect(res.passo).toBe(1);
    expect(res.teto).toBe(13);
    const troca = chamadasCom("SET passo = $3");
    expect(troca[0]?.values?.[2]).toBe(1);
    expect(troca[0]?.values?.[3]).toBe(13);
    const campanha = chamadasCom("UPDATE public.prospecting_campaigns");
    expect(campanha[0]?.values?.[2]).toBe(13);
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[2]).toBe("subida");
  });

  it("sem demanda não sobe, mesmo com os dias saudáveis", async () => {
    mocks.hoje = "2026-12-08";
    mocks.linha = linhaBase({
      passo: 0,
      teto_aplicado: 5,
      dias_saudaveis: 3,
      dias_medidos: 3,
      dias_no_teto: 0,
      respostas_no_passo: 6,
      enviados_no_passo: 15,
      entrou_no_passo_em: "2026-12-04",
      ultima_avaliacao_em: "2026-12-06",
    });
    mocks.dailyLimit = 5;
    mocks.porDia = {
      "2026-12-07": diaBase({ enviados: 2, respostas: 1 }),
      "2026-12-08": diaBase(),
    };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", TERCA, "req-1");

    expect(res.acao).toBe("nenhuma");
    expect(res.detalhe?.motivos_sem_subida as string[]).toContain("sem_demanda");
    expect(chamadasCom("SET passo = $3")).toHaveLength(0);
  });

  it("domingo não é avaliado: a segunda avalia só a segunda-feira", async () => {
    mocks.hoje = "2026-12-08";
    mocks.linha = linhaBase({
      passo: 0,
      teto_aplicado: 5,
      entrou_no_passo_em: "2026-12-05",
      ultima_avaliacao_em: "2026-12-05",
    });
    mocks.dailyLimit = 5;
    mocks.porDia = {
      "2026-12-06": diaBase({ enviados: 9, falhas: 9 }), // domingo: não pode contar
      "2026-12-07": diaBase({ enviados: 5, respostas: 1 }),
      "2026-12-08": diaBase(),
    };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", TERCA, "req-1");

    expect(res.acao).toBe("nenhuma");
    // Só a segunda contou: 1 dia saudável, nada de descida pelo domingo.
    const contadores = chamadasCom("SET dias_saudaveis = $3");
    expect(contadores[0]?.values?.[2]).toBe(1);
    expect(chamadasCom("SET passo = $3")).toHaveLength(0);
  });

  it("backstop: o dia ruim que o tick do dia não pegou desce na avaliação diária", async () => {
    mocks.hoje = "2026-12-08";
    mocks.linha = linhaBase({
      passo: 1,
      teto_aplicado: 13,
      entrou_no_passo_em: "2026-12-04",
      ultima_avaliacao_em: "2026-12-06",
    });
    mocks.dailyLimit = 13;
    mocks.porDia = {
      // Segunda ruim (30% de falha); terça limpa (o intradiário não dispara).
      "2026-12-07": diaBase({ enviados: 7, falhas: 3 }),
      "2026-12-08": diaBase(),
    };

    const res = await avaliarEscadaDaOrganizacao(fakePool() as never, "org-1", TERCA, "req-1");

    expect(res.acao).toBe("descida_backstop");
    expect(res.passo).toBe(0);
    expect(res.detalhe?.motivo).toBe("falha_entrega_maior_20_porcento");
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[2]).toBe("descida");
  });
});

describe("a fixação manual do passo", () => {
  it("fixa o passo e o teto, e trava a avaliação", async () => {
    mocks.linha = linhaBase({ passo: 1, teto_aplicado: 13 });

    await fixarPassoDaEscada(fakePool() as never, {
      organizationId: "org-1",
      tenantId: 2,
      passo: 3,
      teto: 50,
      motivo: "decisao_explicita_do_dono",
      requestId: "req-1",
    });

    const escada = chamadasCom("UPDATE public.prospecting_escada");
    expect(escada).toHaveLength(1);
    expect(escada[0]?.values?.[2]).toBe(3);
    expect(escada[0]?.values?.[3]).toBe(50);
    const campanha = chamadasCom("UPDATE public.prospecting_campaigns");
    expect(campanha[0]?.values?.[2]).toBe(50);
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[2]).toBe("fixacao_manual");
    expect(eventos[0]?.values?.[7]).toBe("decisao_explicita_do_dono");
  });

  it("teto manual acima de 50 é recusado — o schema da campanha não aceita", async () => {
    await expect(
      fixarPassoDaEscada(fakePool() as never, {
        organizationId: "org-1",
        tenantId: 2,
        passo: 4,
        teto: 70,
        motivo: "decisao_explicita_do_dono",
      }),
    ).rejects.toThrow("teto manual fora de 1..50: 70");
  });

  it("liberar devolve o tenant à escada", async () => {
    mocks.linha = linhaBase({ passo: 2, teto_aplicado: 25, fixado_manualmente: true });

    await liberarPassoDaEscada(fakePool() as never, "org-1", 2, "dono_liberou", "req-1");

    const escada = chamadasCom("UPDATE public.prospecting_escada");
    expect(escada).toHaveLength(1);
    expect(escada[0]?.sql).toContain("fixado_manualmente = false");
    const eventos = chamadasCom("INSERT INTO public.prospecting_escada_eventos");
    expect(eventos[0]?.values?.[7]).toBe("dono_liberou");
  });
});
