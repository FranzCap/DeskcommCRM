/**
 * O SELO DE FOLLOW-UP DO QUADRO (parte C, item 3).
 *
 * O item da fila B2B já tem `next_send_at`/`finalidade`: o quadro expõe o
 * follow-up pendente do lead em `followup_pendente` e o card desenha o selo
 * "follow-up agendado para <data>". O grafo `lead_state` é fixo e não tem
 * passo de follow-up — o selo NUNCA é estágio.
 *
 * As réguas deste arquivo (todas no nível da rota, contra o dublê de banco):
 *
 *  (a) lead com follow-up pendente sai com o selo (o mais próximo, quando há
 *      mais de um) e lead sem follow-up sai sem o campo;
 *  (b) item enviado, item de abordagem e item sem data NÃO dão selo;
 *  (c) item de OUTRA org não vaza para o quadro (isolamento por tenant);
 *  (d) o selo não cria estágio: a lista de etapas volta byte a byte a
 *      semeada e nenhuma escrita toca `crm_stages`.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: vi.fn(async () => ({
    id: "11111111-1111-4111-8111-111111111111",
    idioma: "pt-BR",
  })),
}));

import {
  ORG_ID,
  OUTRA_ORG,
  PIPE,
  etapa,
  funilRow,
  makeDb,
  negocio,
  type DbOpts,
} from "@/tests/helpers/stages-db-double";

/** O funil com `settings` vazio: nenhum campo `file`, nenhum recorte ligado. */
function banco(opts: DbOpts = {}) {
  return makeDb({
    pipelines: [funilRow({ id: PIPE, name: "Pedidos", settings: { fields: [], lost_reasons: [] } })],
    stages: [etapa({ id: "e1", name: "Novo", position: 1000 })],
    ...opts,
  });
}

function semearNegocios() {
  return [
    negocio("n1", "e1", { status: "open", position_in_stage: 10, contact_id: null }),
    negocio("n2", "e1", { status: "open", position_in_stage: 20, contact_id: null }),
  ];
}

function itemFila(over: Record<string, unknown>) {
  return {
    id: `q-${String(over.lead_id)}-${String(over.finalidade)}-${String(over.status)}`,
    organization_id: ORG_ID,
    lead_id: "n1",
    status: "pending",
    finalidade: "followup",
    next_send_at: "2026-12-09T13:00:00Z",
    ...over,
  };
}

async function lerQuadro(): Promise<{
  status: number;
  corpo: {
    data?: {
      leads?: Array<Record<string, unknown>>;
      stages?: Array<Record<string, unknown>>;
      truncado?: true;
    };
  };
}> {
  const { GET } = await import("./route");
  const res = await GET(new NextRequest(`http://localhost/api/v1/pipelines/${PIPE}/board`), {
    params: Promise.resolve({ id: PIPE }),
  });
  return { status: res.status, corpo: (await res.json()) as never };
}

const selo = (lead: Record<string, unknown>) =>
  lead.followup_pendente as { next_send_at?: string; finalidade?: string } | undefined;

describe("GET /board — o selo de follow-up do card (parte C, item 3)", () => {
  it("(a) lead com follow-up pendente tem o selo (o mais próximo); lead sem, não tem", async () => {
    const db = banco({
      leads: semearNegocios(),
      queueItems: [
        itemFila({ next_send_at: "2026-12-11T13:00:00Z" }),
        itemFila({ next_send_at: "2026-12-09T13:00:00Z" }),
      ],
    });

    const { status, corpo } = await lerQuadro();
    expect(status).toBe(200);

    const cards = corpo.data?.leads ?? [];
    expect(cards).toHaveLength(2);
    const [n1, n2] = cards;
    expect(selo(n1 ?? {})).toEqual({
      next_send_at: "2026-12-09T13:00:00Z",
      finalidade: "followup",
    });
    expect("followup_pendente" in (n2 ?? {})).toBe(false);
    // O selo não move o card: o estágio é o mesmo de antes.
    expect(n1?.stage_id).toBe("e1");
    expect(n2?.stage_id).toBe("e1");
    // Nenhuma escrita no banco — o selo é só leitura.
    expect(db.escritas).toHaveLength(0);
  });

  it("(b) enviado, abordagem e sem data não dão selo", async () => {
    banco({
      leads: semearNegocios(),
      queueItems: [
        itemFila({ status: "sent" }),
        itemFila({ finalidade: "abordagem_inicial" }),
        itemFila({ next_send_at: null }),
        itemFila({ lead_id: "n-fora" }),
      ],
    });

    const { status, corpo } = await lerQuadro();
    expect(status).toBe(200);

    const cards = corpo.data?.leads ?? [];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect("followup_pendente" in card).toBe(false);
    }
  });

  it("(c) item de outra org não vaza para o quadro", async () => {
    banco({
      leads: semearNegocios(),
      queueItems: [itemFila({ organization_id: OUTRA_ORG })],
    });

    const { status, corpo } = await lerQuadro();
    expect(status).toBe(200);

    const cards = corpo.data?.leads ?? [];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect("followup_pendente" in card).toBe(false);
    }
  });

  it("(d) o selo NUNCA cria estágio: as etapas voltam como foram semeadas", async () => {
    const db = banco({
      leads: semearNegocios(),
      queueItems: [itemFila({})],
    });

    const { status, corpo } = await lerQuadro();
    expect(status).toBe(200);

    const stages = corpo.data?.stages ?? [];
    expect(stages).toHaveLength(1);
    expect(stages[0]?.id).toBe("e1");
    expect(stages[0]?.name).toBe("Novo");
    // Nenhuma escrita em `crm_stages` — nem insert, nem update.
    expect(db.escritas.filter((e) => e.table === "crm_stages")).toHaveLength(0);
  });
});
