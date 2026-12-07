import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * Tela da Fila B2B: contagens por estado, filtros, lista e detalhe do item
 * (tentativas, erro e histórico).
 */

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ apiClient: api }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (text: string) => text }));

import { FilaB2BClient } from "./_client";

const ITEM_PENDENTE = {
  id: "22222222-2222-4222-8222-222222222222",
  organization_id: "11111111-1111-4111-8111-111111111111",
  tenant_id: 2,
  lead_id: "33333333-3333-4333-8333-333333333333",
  origin: "site_gerado",
  finalidade: "abordagem_inicial",
  priority: 10,
  status: "pending",
  campaign_id: "44444444-4444-4444-8444-444444444444",
  campaign_name: "Campanha Sites",
  channel_session_id: null,
  channel_name: null,
  agent_id: null,
  contact_id: null,
  contact_name: "Padaria Exemplo",
  contact_phone: "+5511999990000",
  conversation_id: null,
  site_url: "https://padaria.test/",
  external_id: null,
  attempts: 0,
  last_error: null,
  reserved_at: null,
  sent_at: null,
  next_send_at: "2026-12-06T12:00:00.000Z",
  created_at: "2026-12-06T10:00:00.000Z",
  updated_at: "2026-12-06T10:00:00.000Z",
  lead_title: "Padaria Exemplo",
  travado: false,
};

const ITEM_FALHOU = {
  ...ITEM_PENDENTE,
  id: "55555555-5555-4555-8555-555555555555",
  status: "failed",
  attempts: 3,
  last_error: "numero_sem_whatsapp",
  lead_title: "Oficina Modelo",
  contact_name: "Oficina Modelo",
  travado: false,
};

const ITEM_TRAVADO = {
  ...ITEM_PENDENTE,
  id: "66666666-6666-4666-8666-666666666666",
  status: "reserved",
  lead_title: "Mercado Central",
  contact_name: "Mercado Central",
  travado: true,
};

const LISTA = {
  items: [ITEM_PENDENTE, ITEM_FALHOU, ITEM_TRAVADO],
  contagens: {
    por_status: {
      pending: 1,
      reserved: 1,
      sending: 0,
      sent: 0,
      failed: 1,
      replied: 0,
      optout: 0,
      cancelled: 0,
      blocked_lgpd: 0,
    },
    total: 3,
  },
  limit: 50,
  offset: 0,
  tenants: [2],
  campanhas: [{ id: "44444444-4444-4444-8444-444444444444", name: "Campanha Sites" }],
};

const DETALHE = {
  item: ITEM_FALHOU,
  eventos: [
    {
      event_type: "created",
      request_id: "r1",
      payload: {},
      created_at: "2026-12-06T10:00:00.000Z",
    },
    {
      event_type: "failed",
      request_id: "r2",
      payload: {},
      created_at: "2026-12-06T10:05:00.000Z",
    },
  ],
};

function renderizar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <FilaB2BClient />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation(async (url: string) => {
    if (url.includes("/queue/")) return { data: DETALHE };
    return { data: LISTA };
  });
});

afterEach(() => cleanup());

describe("tela da Fila B2B", () => {
  it("mostra as contagens por estado e as linhas da fila", async () => {
    renderizar();
    expect(await screen.findByText("Padaria Exemplo")).toBeInTheDocument();
    expect(screen.getByText("Oficina Modelo")).toBeInTheDocument();
    expect(screen.getByText("Mercado Central")).toBeInTheDocument();
    // Contagens: o botão de cada estado carrega o número.
    expect(screen.getByRole("button", { name: "Na fila (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Falhou (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Todos (3)" })).toBeInTheDocument();
    // O erro da última tentativa aparece na linha.
    expect(screen.getByText("numero_sem_whatsapp")).toBeInTheDocument();
    // O travado é marcado na linha.
    expect(screen.getByText("Travado")).toBeInTheDocument();
    // A campanha aparece no filtro e nas linhas (mais de uma ocorrência).
    expect(screen.getAllByText("Campanha Sites").length).toBeGreaterThan(1);
  });

  it("o botão do estado filtra a lista por ele", async () => {
    renderizar();
    await screen.findByText("Padaria Exemplo");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Falhou (1)" }));
    });
    await waitFor(() => {
      const chamadas = api.get.mock.calls.map((c) => String(c[0]));
      expect(chamadas.some((u) => u.includes("status=failed"))).toBe(true);
    });
  });

  it("clicar na linha abre o detalhe com tentativas, erro e histórico", async () => {
    renderizar();
    await screen.findByText("Oficina Modelo");
    await act(async () => {
      fireEvent.click(screen.getByText("Oficina Modelo"));
    });
    expect(await screen.findByText("Detalhe do item")).toBeInTheDocument();
    expect(screen.getByText("Último erro")).toBeInTheDocument();
    // O erro aparece na linha E no detalhe.
    expect(screen.getAllByText("numero_sem_whatsapp")).toHaveLength(2);
    expect(screen.getByText("Histórico")).toBeInTheDocument();
    expect(screen.getByText("failed")).toBeInTheDocument();
    expect(screen.getByText("created")).toBeInTheDocument();
  });

  it("lista vazia diz que não há item com estes filtros", async () => {
    api.get.mockImplementation(async (url: string) => {
      if (url.includes("/queue/")) return { data: DETALHE };
      return { data: { ...LISTA, items: [], contagens: { por_status: {}, total: 0 } } };
    });
    renderizar();
    expect(await screen.findByText("Nenhum item na fila com estes filtros.")).toBeInTheDocument();
  });
});
