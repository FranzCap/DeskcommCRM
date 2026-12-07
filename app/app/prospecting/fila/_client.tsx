"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";
import {
  FINALIDADES_DA_FILA_B2B,
  ORIGENS_DA_FILA_B2B,
  ROTULOS_DOS_STATUS_DA_FILA,
  STATUS_DA_FILA_B2B,
  type DetalheDoItemDaFilaB2B,
  type ItemDaFilaB2B,
  type StatusDaFilaB2B,
} from "@/lib/prospecting/fila-b2b-leitura";

type ListaDaFila = {
  items: ItemDaFilaB2B[];
  contagens: { por_status: Record<StatusDaFilaB2B, number>; total: number };
  limit: number;
  offset: number;
  tenants: number[];
  campanhas: { id: string; name: string }[];
};

const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

function nomeDoItem(item: ItemDaFilaB2B): string {
  return item.lead_title ?? item.contact_name ?? item.lead_id;
}

function quando(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString();
}

const ROTULOS_DA_ORIGEM: Record<string, string> = {
  site_gerado: "Site gerado",
  hunter_b2b: "Hunter",
  superadmin_pendente: "Superadmin",
};

const ROTULOS_DA_FINALIDADE: Record<string, string> = {
  abordagem_inicial: "Abordagem",
  followup: "Follow-up",
};

export function FilaB2BClient() {
  const t = useT();
  const [status, setStatus] = useState<"" | StatusDaFilaB2B>("");
  const [origin, setOrigin] = useState("");
  const [finalidade, setFinalidade] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [campaignId, setCampaignId] = useState("");
  const [busca, setBusca] = useState("");
  const [offset, setOffset] = useState(0);
  const [detalheId, setDetalheId] = useState<string | null>(null);

  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (origin) params.set("origin", origin);
  if (finalidade) params.set("finalidade", finalidade);
  if (tenantId) params.set("tenant_id", tenantId);
  if (campaignId) params.set("campaign_id", campaignId);
  if (busca.trim()) params.set("busca", busca.trim());
  params.set("offset", String(offset));
  const queryString = params.toString();

  const query = useQuery({
    queryKey: ["fila-b2b", queryString],
    queryFn: async () =>
      (await apiClient.get<{ data: ListaDaFila }>(`/api/v1/prospecting/queue?${queryString}`))
        .data,
    // A fila anda sozinha enquanto houver item esperando ou travado: sem
    // recarregar, o operador veria o estado de quando abriu a tela.
    refetchInterval: (consulta) => {
      const lista = consulta.state.data as ListaDaFila | undefined;
      if (!lista) return false;
      const esperando = (lista.contagens.por_status.pending ?? 0) > 0;
      const travado = lista.items.some((i) => i.travado);
      return esperando || travado ? 15000 : false;
    },
  });
  const data = query.data;

  const detalheQuery = useQuery({
    queryKey: ["fila-b2b-item", detalheId],
    queryFn: async () =>
      (
        await apiClient.get<{ data: DetalheDoItemDaFilaB2B }>(
          `/api/v1/prospecting/queue/${detalheId}`,
        )
      ).data,
    enabled: detalheId !== null,
  });
  const detalhe = detalheQuery.data;

  function limparFiltros() {
    setStatus("");
    setOrigin("");
    setFinalidade("");
    setTenantId("");
    setCampaignId("");
    setBusca("");
    setOffset(0);
    setDetalheId(null);
  }

  const total = data?.contagens.total ?? 0;
  const fimDaPagina = Math.min(offset + (data?.limit ?? 50), total);

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-col gap-6 p-4 md:p-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium tracking-widest text-muted-foreground uppercase">CRM</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight">{t("Fila B2B")}</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            {t("O que está esperando, o que travou e o que já foi enviado — por tenant e por campanha.")}
          </p>
        </div>
      </header>

      {query.error && (
        <div role="alert" className="rounded-lg border border-destructive p-4 text-sm text-destructive">
          {query.error instanceof Error
            ? query.error.message
            : t("Falha ao carregar a fila.")}
        </div>
      )}
      {!data && !query.error && <p role="status">{t("Carregando fila…")}</p>}

      {data && (
        <>
          <Card className="p-5">
            <div className="flex flex-wrap gap-2" role="group" aria-label={t("Contagem por estado")}>
              <Button
                variant={status === "" ? "default" : "outline"}
                size="sm"
                onClick={() => {
                  setStatus("");
                  setOffset(0);
                }}
              >
                {t("Todos")} ({data.contagens.total})
              </Button>
              {STATUS_DA_FILA_B2B.map((s) => (
                <Button
                  key={s}
                  variant={status === s ? "default" : "outline"}
                  size="sm"
                  onClick={() => {
                    setStatus(status === s ? "" : s);
                    setOffset(0);
                  }}
                >
                  {t(ROTULOS_DOS_STATUS_DA_FILA[s])} ({data.contagens.por_status[s] ?? 0})
                </Button>
              ))}
            </div>
          </Card>

          <Card className="p-5">
            <div className="grid gap-4 md:grid-cols-3 lg:grid-cols-6">
              <div>
                <Label htmlFor="fila-origem">{t("Origem")}</Label>
                <select
                  id="fila-origem"
                  className={selectClass}
                  value={origin}
                  onChange={(e) => {
                    setOrigin(e.target.value);
                    setOffset(0);
                  }}
                >
                  <option value="">{t("Todas")}</option>
                  {ORIGENS_DA_FILA_B2B.map((o) => (
                    <option key={o} value={o}>
                      {t(ROTULOS_DA_ORIGEM[o] ?? o)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="fila-finalidade">{t("Finalidade")}</Label>
                <select
                  id="fila-finalidade"
                  className={selectClass}
                  value={finalidade}
                  onChange={(e) => {
                    setFinalidade(e.target.value);
                    setOffset(0);
                  }}
                >
                  <option value="">{t("Todas")}</option>
                  {FINALIDADES_DA_FILA_B2B.map((f) => (
                    <option key={f} value={f}>
                      {t(ROTULOS_DA_FINALIDADE[f] ?? f)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="fila-tenant">{t("Tenant")}</Label>
                <select
                  id="fila-tenant"
                  className={selectClass}
                  value={tenantId}
                  onChange={(e) => {
                    setTenantId(e.target.value);
                    setOffset(0);
                  }}
                >
                  <option value="">{t("Todos")}</option>
                  {data.tenants.map((tenant) => (
                    <option key={tenant} value={String(tenant)}>
                      {tenant}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="fila-campanha">{t("Campanha")}</Label>
                <select
                  id="fila-campanha"
                  className={selectClass}
                  value={campaignId}
                  onChange={(e) => {
                    setCampaignId(e.target.value);
                    setOffset(0);
                  }}
                >
                  <option value="">{t("Todas")}</option>
                  {data.campanhas.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <Label htmlFor="fila-busca">{t("Buscar")}</Label>
                <Input
                  id="fila-busca"
                  value={busca}
                  onChange={(e) => {
                    setBusca(e.target.value);
                    setOffset(0);
                  }}
                  placeholder={t("Empresa, contato ou id do lead")}
                />
              </div>
            </div>
            <div className="mt-4">
              <Button variant="outline" size="sm" onClick={limparFiltros}>
                {t("Limpar filtros")}
              </Button>
            </div>
          </Card>

          <Card className="overflow-x-auto p-0">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead>
                <tr className="border-b text-muted-foreground">
                  <th className="px-4 py-3 font-medium">{t("Lead")}</th>
                  <th className="px-4 py-3 font-medium">{t("Tenant")}</th>
                  <th className="px-4 py-3 font-medium">{t("Campanha")}</th>
                  <th className="px-4 py-3 font-medium">{t("Origem")}</th>
                  <th className="px-4 py-3 font-medium">{t("Estado")}</th>
                  <th className="px-4 py-3 font-medium">{t("Tentativas")}</th>
                  <th className="px-4 py-3 font-medium">{t("Próximo envio")}</th>
                  <th className="px-4 py-3 font-medium">{t("Criado em")}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr
                    key={item.id}
                    className="cursor-pointer border-b last:border-0 hover:bg-muted/40"
                    onClick={() => setDetalheId(detalheId === item.id ? null : item.id)}
                  >
                    <td className="px-4 py-3">
                      <span className="font-medium">{nomeDoItem(item)}</span>
                      {item.last_error && (
                        <span
                          className="mt-1 block max-w-xs truncate text-xs text-destructive"
                          title={item.last_error}
                        >
                          {item.last_error}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">{item.tenant_id}</td>
                    <td className="px-4 py-3">{item.campaign_name ?? "—"}</td>
                    <td className="px-4 py-3">
                      {t(ROTULOS_DA_ORIGEM[item.origin] ?? item.origin)}
                      <span className="block text-xs text-muted-foreground">
                        {t(ROTULOS_DA_FINALIDADE[item.finalidade] ?? item.finalidade)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={item.status === "failed" ? "destructive" : "secondary"}>
                        {t(ROTULOS_DOS_STATUS_DA_FILA[item.status])}
                      </Badge>
                      {item.travado && (
                        <span className="mt-1 block text-xs font-medium text-destructive">
                          {t("Travado")}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">{item.attempts}</td>
                    <td className="px-4 py-3">{quando(item.next_send_at)}</td>
                    <td className="px-4 py-3">{quando(item.created_at)}</td>
                  </tr>
                ))}
                {data.items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-muted-foreground">
                      {t("Nenhum item na fila com estes filtros.")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </Card>

          <div className="flex items-center justify-between gap-4">
            <p className="text-sm text-muted-foreground">
              {total === 0
                ? t("Nenhum item")
                : `${offset + 1}–${fimDaPagina} ${t("de")} ${total}`}
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - (data.limit ?? 50)))}
              >
                {t("Anterior")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={fimDaPagina >= total}
                onClick={() => setOffset(offset + (data.limit ?? 50))}
              >
                {t("Próxima")}
              </Button>
            </div>
          </div>

          {detalheId && (
            <Card className="p-5">
              <div className="flex items-start justify-between gap-4">
                <h2 className="text-lg font-semibold">{t("Detalhe do item")}</h2>
                <Button variant="outline" size="sm" onClick={() => setDetalheId(null)}>
                  {t("Fechar")}
                </Button>
              </div>
              {detalheQuery.isPending && <p role="status" className="mt-4 text-sm text-muted-foreground">{t("Carregando detalhe…")}</p>}
              {detalheQuery.error && (
                <p role="alert" className="mt-4 text-sm text-destructive">
                  {t("Falha ao carregar o detalhe.")}
                </p>
              )}
              {detalhe && (
                <div className="mt-4 grid gap-4 md:grid-cols-2">
                  <dl className="space-y-2 text-sm">
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Lead")}</dt>
                      <dd className="font-medium">{nomeDoItem(detalhe.item)}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Contato")}</dt>
                      <dd>
                        {detalhe.item.contact_name ?? "—"}
                        {detalhe.item.contact_phone ? ` · ${detalhe.item.contact_phone}` : ""}
                      </dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Site")}</dt>
                      <dd className="break-all">{detalhe.item.site_url ?? "—"}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Campanha")}</dt>
                      <dd>{detalhe.item.campaign_name ?? "—"}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Canal")}</dt>
                      <dd>{detalhe.item.channel_name ?? "—"}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Tentativas")}</dt>
                      <dd>{detalhe.item.attempts}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Último erro")}</dt>
                      <dd className="break-words text-destructive">{detalhe.item.last_error ?? "—"}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Enviado em")}</dt>
                      <dd>{quando(detalhe.item.sent_at)}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-36 shrink-0 text-muted-foreground">{t("Próximo envio")}</dt>
                      <dd>{quando(detalhe.item.next_send_at)}</dd>
                    </div>
                  </dl>
                  <div>
                    <h3 className="text-sm font-semibold">{t("Histórico")}</h3>
                    {detalhe.eventos.length === 0 ? (
                      <p className="mt-2 text-sm text-muted-foreground">{t("Sem eventos registrados.")}</p>
                    ) : (
                      <ul className="mt-2 space-y-2 text-sm">
                        {detalhe.eventos.map((evento, i) => (
                          <li key={`${evento.created_at}-${i}`} className="border-l-2 pl-3">
                            <span className="font-medium">{evento.event_type}</span>
                            <span className="ml-2 text-muted-foreground">{quando(evento.created_at)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </main>
  );
}
