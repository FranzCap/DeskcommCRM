import { DragDropContext, Droppable } from "@hello-pangea/dnd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildCardInput } from "@/lib/kanban/card-state";
import type { Lead } from "@/lib/types/leads";

import { KanbanCard } from "./KanbanCard";

/**
 * O SELO DE FOLLOW-UP NO CARD (parte C, item 3).
 *
 * O quadro expõe o follow-up pendente do lead em `followup_pendente` e o card
 * desenha o selo "follow-up agendado para <data>" na faixa do dono (④), ao
 * lado do selo de tarefas.
 *
 * Prova, olhando a ÁRVORE renderizada: o selo aparece com a data certa e some
 * sem follow-up; o rodapé mantém a altura fixa (a faixa já tem `h-6`/`h-5` e
 * o selo não a estoura); e o selo convive com o selo de tarefas. NÃO prova
 * altura em pixel: o jsdom não faz layout — a altura é medida no e2e, como o
 * teste de densidade (#3461) já declara.
 */

vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
vi.mock("@/hooks/auth/AuthProvider", () => ({
  usePermission: () => true,
  useUser: () => ({ id: "u-1" }),
  useActiveOrg: () => ({ orgId: "o-1", currency: "BRL" }),
}));
// Os diálogos do menu de ações não fazem parte desta medida: o que se olha aqui
// é o CORPO do card. Dublados, eles não arrastam a org, a moeda e as rotas de
// cada um para dentro do caso.
vi.mock("./EditLeadDialog", () => ({ EditLeadDialog: () => null }));
vi.mock("./LoseLeadDialog", () => ({ LoseLeadDialog: () => null }));
vi.mock("./MoveToOtherPipelineDialog", () => ({ MoveToOtherPipelineDialog: () => null }));
vi.mock("@/hooks/kanban/useUpdateLead", () => ({
  useWinLead: () => ({ mutate: vi.fn(), isPending: false }),
  useEditLead: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/inbox/useAssignableMembers", () => ({
  useAssignableMembers: () => ({ data: [] }),
}));
vi.mock("@/hooks/kanban/useAssignableAgents", () => ({
  useAssignableAgents: () => ({ data: [] }),
}));
vi.mock("@/lib/api/client", () => ({
  apiClient: { post: vi.fn(), get: vi.fn(), patch: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...resto }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...resto}>
      {children}
    </a>
  ),
}));

const AGORA = new Date("2026-10-27T12:00:00Z");
const ENTRADA_NA_ETAPA = "2026-10-22T12:00:00Z";

function leadBase(over: Record<string, unknown> = {}) {
  return {
    id: "l-1",
    title: "Proposta da ACME — renovação anual de contrato",
    value_cents: 250_000,
    currency: "BRL",
    tags: ["vip"],
    stage_changed_at: ENTRADA_NA_ETAPA,
    created_at: ENTRADA_NA_ETAPA,
    owner_kind: "user",
    owner_user_id: "u-1",
    owner_agent_id: null,
    owner_agent: null,
    owner_user: { full_name: "Marcos" },
    next_action: null,
    score: null,
    contact_id: "c-1",
    contact_phone: "+55 11 98888-7777",
    contact_email: "ana@exemplo.com",
    contact_links: [],
    conversa: {
      id: "conv-1",
      preview: "Quero saber o preço",
      last_message_at: "2026-10-26T10:00:00Z",
      unread: 0,
    },
    tarefas: [],
    ...over,
  } as unknown as Lead;
}

function montar(lead: Lead, denso = false) {
  const cliente = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const card = buildCardInput(lead, {
    stageName: "Negociação",
    ownerNames: new Map([["u-1", "Marcos"]]),
    coolingIds: new Set<string>(),
    reactivations: new Map(),
    canonicalTags: [],
    now: AGORA,
  });
  return render(
    <QueryClientProvider client={cliente}>
      <DragDropContext onDragEnd={() => undefined}>
        <Droppable droppableId="etapa-1" type="LEAD">
          {() => (
            <div>
              <KanbanCard
                card={card}
                lead={lead}
                index={0}
                pipelineId="p-1"
                etapas={[]}
                denso={denso}
              />
            </div>
          )}
        </Droppable>
      </DragDropContext>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("o selo de follow-up no card (parte C, item 3)", () => {
  it("lead com follow-up pendente mostra o selo com a data, na faixa do dono", () => {
    const lead = leadBase({
      followup_pendente: { next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    });
    montar(lead);

    const selo = screen.getByTestId("selo-followup");
    expect(selo).toBeInTheDocument();
    expect(selo).toHaveTextContent("09/12");
    expect(selo).toHaveAttribute("title", "Follow-up agendado para 09/12");
    expect(selo).toHaveAttribute("aria-label", "Follow-up agendado para 09/12");
    // Na faixa do dono (④), junto do selo de tarefas — não num bloco novo.
    const rodape = screen.getByTestId("rodape-do-card");
    expect(within(rodape).getByTestId("selo-followup")).toBeInTheDocument();
  });

  it("lead sem follow-up pendente não tem selo nenhum", () => {
    montar(leadBase());

    expect(screen.queryByTestId("selo-followup")).toBeNull();
  });

  it("o selo convive com o selo de tarefas, no mesmo rodapé", () => {
    const lead = leadBase({
      tarefas: { abertas: 2, atrasadas: 0 },
      followup_pendente: { next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    });
    montar(lead);

    const rodape = screen.getByTestId("rodape-do-card");
    expect(within(rodape).getByTestId("selo-followup")).toBeInTheDocument();
    // O selo de tarefas continua lá: 2 abertas.
    expect(within(rodape).getByText("2")).toBeInTheDocument();
  });

  it("o rodapé mantém a altura fixa com o selo — confortável e compacto", () => {
    const lead = leadBase({
      followup_pendente: { next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    });

    const confortavel = montar(lead, false);
    expect(confortavel.getByTestId("rodape-do-card")).toHaveClass("h-6");
    confortavel.unmount();

    const compacto = montar(lead, true);
    expect(compacto.getByTestId("rodape-do-card")).toHaveClass("h-5");
  });
});
