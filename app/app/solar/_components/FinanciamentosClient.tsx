"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import {
  ROTULO_DO_STATUS_DO_FINANCIAMENTO,
  STATUS_DO_FINANCIAMENTO,
  type StatusDoFinanciamento,
} from "@/lib/solar/vocabulario";

import { CabecalhoSolar, Carregando, ErroAoCarregar, dinheiro, useDataHora } from "./comum";

interface Financiamento {
  id: string;
  lead_id: string | null;
  lead_titulo: string | null;
  portal: string;
  status: StatusDoFinanciamento;
  protocolo: string | null;
  valor_cents: number | null;
  parcela_cents: number | null;
  parcelas: number | null;
  motivo_negativa: string | null;
  updated_at: string;
}

interface Estado {
  financiamentos: Financiamento[];
  leads_abertos: { id: string; title: string }[];
}

const CHAVE = ["solar", "financiamentos"] as const;

export function FinanciamentosClient() {
  const t = useT();
  const dataHora = useDataHora();
  const qc = useQueryClient();
  const [leadId, setLeadId] = useState("");
  const [portal, setPortal] = useState("");
  const [protocolo, setProtocolo] = useState("");

  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () =>
      (await apiClient.get<{ data: Estado }>("/api/v1/solar/financiamentos")).data,
  });

  const invalidar = () => {
    void qc.invalidateQueries({ queryKey: CHAVE });
    void qc.invalidateQueries({ queryKey: ["solar", "painel"] });
  };
  const criar = useMutation({
    mutationFn: async () =>
      apiClient.post("/api/v1/solar/financiamentos", {
        lead_id: leadId,
        portal: portal.trim(),
        protocolo: protocolo.trim() ? protocolo.trim() : null,
      }),
    onSuccess: () => {
      setProtocolo("");
      invalidar();
    },
    onError: showApiError,
  });
  const mudarStatus = useMutation({
    mutationFn: async (args: { id: string; status: StatusDoFinanciamento }) =>
      apiClient.patch(`/api/v1/solar/financiamentos/${args.id}`, { status: args.status }),
    onSuccess: invalidar,
    onError: showApiError,
  });

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Financiamentos")}
        descricao={t(
          "Cada financiamento com portal, protocolo e andamento. Simulação não é aprovação: o status muda quando a financeira responde.",
        )}
      />
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}

      <section className="space-y-3">
        {(query.data?.financiamentos ?? []).map((f) => (
          <article
            key={f.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4"
          >
            <div>
              <p className="font-medium">
                {f.lead_titulo ?? t("Lead sem nome")}{" "}
                <span className="text-sm font-normal text-text-muted">
                  — {t(ROTULO_DO_STATUS_DO_FINANCIAMENTO[f.status])}
                </span>
              </p>
              <p className="text-sm text-text-muted">
                {f.portal}
                {f.protocolo ? ` · ${t("protocolo")} ${f.protocolo}` : ""}
                {f.valor_cents !== null ? ` · ${dinheiro(f.valor_cents)}` : ""}
                {f.parcela_cents !== null
                  ? ` · ${f.parcelas ?? ""}x ${dinheiro(f.parcela_cents)}`
                  : ""}
                {` · ${t("atualizado em")} ${dataHora(f.updated_at)}`}
              </p>
              {f.status === "recusado" && f.motivo_negativa ? (
                <p className="text-sm text-text-muted">
                  {t("Motivo da negativa")}: {f.motivo_negativa}
                </p>
              ) : null}
            </div>
            <label className="text-sm">
              <span className="sr-only">{t("Mudar status")}</span>
              <select
                className="rounded-md border bg-background px-2 py-1.5 text-sm"
                value={f.status}
                disabled={mudarStatus.isPending}
                onChange={(e) =>
                  mudarStatus.mutate({ id: f.id, status: e.target.value as StatusDoFinanciamento })
                }
              >
                {STATUS_DO_FINANCIAMENTO.map((status) => (
                  <option key={status} value={status}>
                    {t(ROTULO_DO_STATUS_DO_FINANCIAMENTO[status])}
                  </option>
                ))}
              </select>
            </label>
          </article>
        ))}
        {query.data && query.data.financiamentos.length === 0 ? (
          <p className="rounded-lg border bg-card p-4 text-sm text-text-muted">
            {t("Nenhum financiamento registrado ainda.")}
          </p>
        ) : null}
      </section>

      <form
        className="space-y-3 rounded-lg border bg-card p-4"
        onSubmit={(e) => {
          e.preventDefault();
          criar.mutate();
        }}
      >
        <h2 className="font-medium">{t("Registrar financiamento")}</h2>
        <div className="flex flex-wrap gap-3">
          <div className="space-y-1">
            <Label htmlFor="fin-lead">{t("Lead")}</Label>
            <select
              id="fin-lead"
              className="block rounded-md border bg-background px-2 py-2 text-sm"
              value={leadId}
              required
              onChange={(e) => setLeadId(e.target.value)}
            >
              <option value="">{t("Escolha o lead")}</option>
              {(query.data?.leads_abertos ?? []).map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.title}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="fin-portal">{t("Portal / financeira")}</Label>
            <Input
              id="fin-portal"
              value={portal}
              onChange={(e) => setPortal(e.target.value)}
              required
              maxLength={80}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fin-protocolo">{t("Protocolo (opcional)")}</Label>
            <Input
              id="fin-protocolo"
              value={protocolo}
              onChange={(e) => setProtocolo(e.target.value)}
              maxLength={120}
            />
          </div>
        </div>
        <Button
          type="submit"
          className="bg-orange-500 text-white hover:bg-orange-600"
          disabled={criar.isPending || !leadId}
        >
          {t("Registrar")}
        </Button>
      </form>
    </div>
  );
}
