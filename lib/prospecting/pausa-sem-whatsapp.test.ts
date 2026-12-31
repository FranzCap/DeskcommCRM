import { beforeEach, describe, expect, it } from "vitest";
import { MOTIVO_DA_ESPERA } from "./porta-da-campanha";
import {
  MOTIVO_DA_PAUSA_SEM_WHATSAPP,
  pausarCampanhasSemWhatsapp,
  retomarCampanhasComWhatsapp,
  sessaoPrecisaDeHumano,
} from "./pausa-sem-whatsapp";

/**
 * A CAMPANHA SEGUE O WHATSAPP DELA (decisão do usuário, 03/dez/2026).
 *
 * Sem WhatsApp conectado a campanha fica DESLIGADA; conectou, ela LIGA
 * AUTOMÁTICA — assim nenhum lead é queimado. A marca
 * `pausada_por_falta_de_whatsapp` é o que separa a pausa automática da pausa
 * manual do tenant: só a automática volta sozinha.
 *
 * Cada caso roda o módulo de verdade, com o banco dublado em memória. O que
 * estes testes provam:
 *
 *  1. `SCAN_QR_CODE`, `FAILED` e sessão inexistente/arquivada pausam — e
 *     `WORKING`, `STARTING` e `STOPPED` não (os dois últimos voltam sozinhos
 *     e adiam o envio pelo teto de 30 min, #3073);
 *  2. a pausa grava a marca e o motivo no cartão;
 *  3. a retomada só acontece com a marca + sessão `WORKING` + janela aberta;
 *  4. a pausa MANUAL do tenant (sem a marca) nunca é desfeita pelo tick —
 *     nem quando o número volta;
 *  5. número ocupado por outra campanha adia com o motivo nomeado, sem
 *     retomar nem pausar nada.
 *
 * Segunda-feira 10h SP: dentro da janela 8–19h.
 */
const AGORA = new Date("2026-12-07T13:00:00Z");
const ORG = "org-1";

type CampanhaEstado = {
  id: string;
  name: string;
  config: unknown;
  channel_session_id: string | null;
  status: "running" | "paused";
  pausada_por_falta_de_whatsapp: boolean;
  error: string | null;
  next_send_at: string | null;
};
type SessaoEstado = { id: string; status: string; archived: boolean; phone?: string };

const estado = {
  campanhas: [] as CampanhaEstado[],
  sessoes: [] as SessaoEstado[],
  canalOcupadoPor: null as { id: string; name: string } | null,
  sqls: [] as string[],
};

function campanha(overrides: Partial<CampanhaEstado> & { id: string }): CampanhaEstado {
  return {
    name: "Campanha",
    config: {},
    channel_session_id: null,
    status: "running",
    pausada_por_falta_de_whatsapp: false,
    error: null,
    next_send_at: "2026-12-07T12:00:00Z",
    ...overrides,
  };
}

/** O banco do módulo: aplica o SQL no estado em memória, como o Postgres. */
function banco() {
  return {
    query: async (sql: string, params?: unknown[]) => {
      estado.sqls.push(sql);
      const s = String(sql);
      // A varredura da pausa: campanhas running com o status da sessão.
      if (s.includes("left join channel_sessions s on s.id = c.channel_session_id")) {
        return {
          rows: estado.campanhas
            .filter((c) => c.status === "running")
            .map((c) => {
              const sessao = estado.sessoes.find((x) => x.id === c.channel_session_id);
              return {
                id: c.id,
                name: c.name,
                status: sessao?.status ?? null,
                motivo: sessao?.archived ? "canal_arquivado" : null,
              };
            }),
        };
      }
      // A pausa: só a running vira paused com a marca.
      if (s.includes("set status='paused',pausada_por_falta_de_whatsapp=true")) {
        const id = params?.[1] as string;
        const linha = estado.campanhas.find((c) => c.id === id);
        if (!linha || linha.status !== "running") return { rows: [] };
        linha.status = "paused";
        linha.pausada_por_falta_de_whatsapp = true;
        linha.error = params?.[2] as string;
        return { rows: [{ id }] };
      }
      // A varredura da retomada: só quem tem a marca.
      if (s.includes("pausada_por_falta_de_whatsapp and status in")) {
        return {
          rows: estado.campanhas
            .filter((c) => c.status === "paused" && c.pausada_por_falta_de_whatsapp)
            .map((c) => ({
              id: c.id,
              name: c.name,
              config: c.config,
              channel_session_id: c.channel_session_id,
            })),
        };
      }
      // A porta única lê campanha+canal numa consulta só.
      if (s.includes("numero_compartilhado")) {
        const linha = estado.campanhas.find((c) => c.id === (params?.[1] as string));
        if (!linha) return { rows: [] };
        const sessao = estado.sessoes.find((x) => x.id === linha.channel_session_id);
        return {
          rows: [
            {
              config: linha.config,
              channel_session_id: linha.channel_session_id,
              canal_status: sessao?.status ?? null,
              canal_arquivado: sessao?.archived ?? null,
              canal_telefone: sessao ? (sessao.phone ?? "5511999990000") : null,
              numero_compartilhado: false,
              outro_running: estado.canalOcupadoPor !== null,
            },
          ],
        };
      }
      // A porta escreve running só com a marca (exigirMarca do tick).
      if (s.includes("set status='running',")) {
        const id = params?.[1] as string;
        const linha = estado.campanhas.find((c) => c.id === id);
        if (!linha || linha.status !== "paused" || !linha.pausada_por_falta_de_whatsapp)
          return { rows: [] };
        linha.status = "running";
        linha.pausada_por_falta_de_whatsapp = false;
        linha.error = null;
        return { rows: [{ id }] };
      }
      // A espera nomeada: grava o motivo, sem tocar em status nem marca.
      if (s.includes("set error=$3,updated_at=now()")) {
        const id = params?.[1] as string;
        const linha = estado.campanhas.find((c) => c.id === id);
        if (linha) linha.error = params?.[2] as string;
        return { rows: [] };
      }
      throw new Error(`SQL não previsto no dublê: ${s.slice(0, 90)}`);
    },
  } as never;
}

beforeEach(() => {
  estado.campanhas = [];
  estado.sessoes = [];
  estado.canalOcupadoPor = null;
  estado.sqls = [];
});

describe("sessaoPrecisaDeHumano", () => {
  it.each([
    [null, true],
    ["SCAN_QR_CODE", true],
    ["FAILED", true],
    ["WORKING", false],
    ["STARTING", false],
    ["STOPPED", false],
  ])("%s → %s", (status, esperado) => {
    expect(sessaoPrecisaDeHumano(status as string | null)).toBe(esperado);
  });
});

describe("pausarCampanhasSemWhatsapp", () => {
  it("pausa SCAN_QR_CODE, FAILED, sessão inexistente e arquivada — e não toca em WORKING, STARTING, STOPPED nem na já pausada", async () => {
    estado.sessoes = [
      { id: "s-qr", status: "SCAN_QR_CODE", archived: false },
      { id: "s-fail", status: "FAILED", archived: false },
      { id: "s-ok", status: "WORKING", archived: false },
      { id: "s-start", status: "STARTING", archived: false },
      { id: "s-stop", status: "STOPPED", archived: false },
      { id: "s-arq", status: "WORKING", archived: true },
    ];
    estado.campanhas = [
      campanha({ id: "c-qr", channel_session_id: "s-qr" }),
      campanha({ id: "c-fail", channel_session_id: "s-fail" }),
      campanha({ id: "c-ok", channel_session_id: "s-ok" }),
      campanha({ id: "c-start", channel_session_id: "s-start" }),
      campanha({ id: "c-stop", channel_session_id: "s-stop" }),
      campanha({ id: "c-sem", channel_session_id: null }),
      campanha({ id: "c-arq", channel_session_id: "s-arq" }),
      campanha({ id: "c-ja", channel_session_id: "s-qr", status: "paused" }),
    ];

    const pausadas = await pausarCampanhasSemWhatsapp(banco(), ORG);

    expect(pausadas.map((c) => c.id)).toEqual(["c-qr", "c-fail", "c-sem", "c-arq"]);
    for (const id of ["c-qr", "c-fail", "c-sem", "c-arq"]) {
      const linha = estado.campanhas.find((c) => c.id === id)!;
      expect(linha.status).toBe("paused");
      expect(linha.pausada_por_falta_de_whatsapp).toBe(true);
      expect(linha.error).toBe(
        id === "c-arq" ? MOTIVO_DA_ESPERA.canal_arquivado : MOTIVO_DA_PAUSA_SEM_WHATSAPP,
      );
    }
    for (const id of ["c-ok", "c-start", "c-stop"]) {
      const linha = estado.campanhas.find((c) => c.id === id)!;
      expect(linha.status).toBe("running");
      expect(linha.pausada_por_falta_de_whatsapp).toBe(false);
      expect(linha.error).toBeNull();
    }
    // A já pausada não é tocada: nem marca, nem motivo novo.
    const ja = estado.campanhas.find((c) => c.id === "c-ja")!;
    expect(ja.pausada_por_falta_de_whatsapp).toBe(false);
    expect(ja.error).toBeNull();
    // A marca vai no UPDATE da pausa (é ela que autoriza a volta automática).
    expect(estado.sqls.some((s) => s.includes("pausada_por_falta_de_whatsapp=true"))).toBe(true);
  });

  it("sessão morta antiga de outra conta não pausa como compartilhada (tenant 6, 31/dez)", async () => {
    estado.sessoes = [{ id: "s-ok", status: "WORKING", archived: false }];
    estado.campanhas = [campanha({ id: "c-ok", channel_session_id: "s-ok" })];

    const pausadas = await pausarCampanhasSemWhatsapp(banco(), ORG);

    expect(pausadas).toEqual([]);
    expect(
      estado.sqls.some((s) =>
        s.includes("outra.status in ('WORKING', 'STARTING', 'SCAN_QR_CODE')"),
      ),
    ).toBe(true);
  });

  it("sem campanha running com sessão caída, não pausa nada", async () => {
    estado.sessoes = [{ id: "s-ok", status: "WORKING", archived: false }];
    estado.campanhas = [campanha({ id: "c-ok", channel_session_id: "s-ok" })];

    const pausadas = await pausarCampanhasSemWhatsapp(banco(), ORG);

    expect(pausadas).toEqual([]);
    expect(estado.campanhas[0]?.status).toBe("running");
  });
});

describe("retomarCampanhasComWhatsapp", () => {
  it("retoma só a marcada com sessão WORKING e janela aberta; a manual, a sem WhatsApp e a fora da janela ficam", async () => {
    estado.sessoes = [
      { id: "s-ok", status: "WORKING", archived: false },
      { id: "s-qr", status: "SCAN_QR_CODE", archived: false },
    ];
    estado.campanhas = [
      campanha({
        id: "r-volta",
        channel_session_id: "s-ok",
        status: "paused",
        pausada_por_falta_de_whatsapp: true,
        error: MOTIVO_DA_PAUSA_SEM_WHATSAPP,
        next_send_at: "2026-12-07T12:00:00Z",
      }),
      campanha({
        id: "r-janela",
        channel_session_id: "s-ok",
        status: "paused",
        pausada_por_falta_de_whatsapp: true,
        error: MOTIVO_DA_PAUSA_SEM_WHATSAPP,
        config: { janela: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: 8, fim: 19 } },
        next_send_at: "2026-12-07T12:01:00Z",
      }),
      campanha({
        id: "r-fechada",
        channel_session_id: "s-ok",
        status: "paused",
        pausada_por_falta_de_whatsapp: true,
        error: MOTIVO_DA_PAUSA_SEM_WHATSAPP,
        config: { janela: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: 20, fim: 21 } },
        next_send_at: "2026-12-07T12:02:00Z",
      }),
      campanha({
        id: "r-sem-wpp",
        channel_session_id: "s-qr",
        status: "paused",
        pausada_por_falta_de_whatsapp: true,
        error: MOTIVO_DA_PAUSA_SEM_WHATSAPP,
        next_send_at: "2026-12-07T12:03:00Z",
      }),
      campanha({
        id: "r-manual",
        channel_session_id: "s-ok",
        status: "paused",
        pausada_por_falta_de_whatsapp: false,
        error: null,
        next_send_at: "2026-12-07T12:04:00Z",
      }),
    ];

    const res = await retomarCampanhasComWhatsapp(banco(), ORG, AGORA, "America/Sao_Paulo");

    expect(res).toEqual({ retomadas: ["r-volta", "r-janela"], esperando: ["r-sem-wpp"] });
    for (const id of ["r-volta", "r-janela"]) {
      const linha = estado.campanhas.find((c) => c.id === id)!;
      expect(linha.status).toBe("running");
      expect(linha.pausada_por_falta_de_whatsapp).toBe(false);
      expect(linha.error).toBeNull();
    }
    for (const id of ["r-fechada", "r-sem-wpp", "r-manual"]) {
      const linha = estado.campanhas.find((c) => c.id === id)!;
      expect(linha.status).toBe("paused");
      expect(linha.pausada_por_falta_de_whatsapp).toBe(id !== "r-manual");
    }
    // A marca entra no WHERE da retomada, não só na varredura: é ela que
    // impede o tick de desfazer uma pausa manual que chegou entre a leitura
    // e a escrita.
    expect(
      estado.sqls.some(
        (s) =>
          s.includes("set status='running',") &&
          s.includes("pausada_pela_janela or pausada_por_falta_de_whatsapp"),
      ),
    ).toBe(true);
  });

  it("número ocupado: não retoma, grava a espera nomeada e segue pausada com a marca", async () => {
    estado.sessoes = [{ id: "s-ok", status: "WORKING", archived: false }];
    estado.canalOcupadoPor = { id: "c-outra", name: "Outra campanha" };
    estado.campanhas = [
      campanha({
        id: "r-ocupada",
        channel_session_id: "s-ok",
        status: "paused",
        pausada_por_falta_de_whatsapp: true,
        error: MOTIVO_DA_PAUSA_SEM_WHATSAPP,
      }),
    ];

    const res = await retomarCampanhasComWhatsapp(banco(), ORG, AGORA, "America/Sao_Paulo");

    expect(res).toEqual({ retomadas: [], esperando: ["r-ocupada"] });
    const linha = estado.campanhas.find((c) => c.id === "r-ocupada")!;
    expect(linha.status).toBe("paused");
    expect(linha.pausada_por_falta_de_whatsapp).toBe(true);
    expect(linha.error).toBe(MOTIVO_DA_ESPERA.canal_ocupado);
  });
});
