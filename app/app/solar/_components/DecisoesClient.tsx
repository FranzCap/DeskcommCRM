"use client";

import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { useActiveOrg } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { useRealtimeChannel } from "@/hooks/realtime/useRealtimeChannel";
import { apiClient } from "@/lib/api/client";
import { ROTULO_DO_TIPO_DE_DECISAO, type TipoDeDecisao } from "@/lib/solar/vocabulario";

import { CabecalhoSolar, Carregando, ErroAoCarregar, dinheiro, useDataHora } from "./comum";

interface Decisao {
  id: string;
  tipo: TipoDeDecisao;
  titulo: string;
  descricao: string | null;
  lead_id: string | null;
  lead_titulo: string | null;
  valor_cents: number | null;
  prazo: string | null;
  status: string;
  criado_por_kind: string;
  decidido_em: string | null;
  motivo_decisao: string | null;
  created_at: string;
}

const CHAVE = ["solar", "decisoes"] as const;

export function DecisoesClient() {
  const t = useT();
  const dataHora = useDataHora();
  const qc = useQueryClient();
  const org = useActiveOrg();
  const [mostrarRespondidas, setMostrarRespondidas] = useState(false);

  const query = useQuery({
    queryKey: [...CHAVE, mostrarRespondidas],
    queryFn: async () =>
      (
        await apiClient.get<{ data: Decisao[] }>(
          `/api/v1/solar/decisoes?status=${mostrarRespondidas ? "todas" : "pendente"}`,
        )
      ).data,
  });

  const aoMudar = useCallback(() => {
    void qc.invalidateQueries({ queryKey: CHAVE });
    void qc.invalidateQueries({ queryKey: ["solar", "painel"] });
  }, [qc]);
  useRealtimeChannel({
    name: org ? `solar-decisoes-${org.orgId}` : "solar-decisoes-desligado",
    postgresChanges: org
      ? {
          event: "*",
          schema: "public",
          table: "solar_decisoes",
          filter: `organization_id=eq.${org.orgId}`,
        }
      : undefined,
    onChange: aoMudar,
    enabled: !!org,
  });

  const decidir = useMutation({
    mutationFn: async (args: { id: string; decisao: "aprovada" | "recusada" }) =>
      apiClient.patch(`/api/v1/solar/decisoes/${args.id}`, { decisao: args.decisao }),
    onSuccess: aoMudar,
    onError: showApiError,
  });

  const pendentes = (query.data ?? []).filter((d) => d.status === "pendente");
  const respondidas = (query.data ?? []).filter((d) => d.status !== "pendente");

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Decisões")}
        descricao={t(
          "Quando o robô precisa do seu sim ou não, o pedido aparece aqui. Ele só continua depois da sua resposta.",
        )}
      />
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}
      {query.data && pendentes.length === 0 ? (
        <p className="rounded-lg border bg-card p-4 text-sm text-text-muted">
          {t("Nenhuma decisão esperando você agora.")}
        </p>
      ) : null}
      <section className="space-y-3">
        {pendentes.map((d) => (
          <article key={d.id} className="rounded-lg border bg-card p-4">
            <p className="text-xs font-medium tracking-wide text-orange-600 uppercase dark:text-orange-400">
              {t(ROTULO_DO_TIPO_DE_DECISAO[d.tipo])}
              {d.lead_titulo ? ` · ${d.lead_titulo}` : ""}
            </p>
            <h2 className="mt-1 font-medium">{d.titulo}</h2>
            {d.descricao ? <p className="mt-1 text-sm text-text-muted">{d.descricao}</p> : null}
            <p className="mt-2 text-sm text-text-muted">
              {d.valor_cents !== null ? `${t("Valor")}: ${dinheiro(d.valor_cents)} · ` : ""}
              {d.prazo ? `${t("Responder até")} ${dataHora(d.prazo)}` : t("Sem prazo")}
            </p>
            <div className="mt-3 flex gap-2">
              <Button
                className="bg-orange-500 text-white hover:bg-orange-600"
                disabled={decidir.isPending}
                onClick={() => decidir.mutate({ id: d.id, decisao: "aprovada" })}
              >
                {t("Aprovar")}
              </Button>
              <Button
                variant="outline"
                disabled={decidir.isPending}
                onClick={() => decidir.mutate({ id: d.id, decisao: "recusada" })}
              >
                {t("Recusar")}
              </Button>
            </div>
          </article>
        ))}
      </section>
      <Button
        variant="ghost"
        className="self-start"
        onClick={() => setMostrarRespondidas((v) => !v)}
      >
        {mostrarRespondidas ? t("Esconder respondidas") : t("Ver respondidas")}
      </Button>
      {mostrarRespondidas && respondidas.length > 0 ? (
        <section className="space-y-2">
          {respondidas.map((d) => (
            <article key={d.id} className="rounded-lg border bg-card p-3 text-sm">
              <span className="font-medium">{d.titulo}</span>{" "}
              <span className="text-text-muted">
                —{" "}
                {d.status === "aprovada"
                  ? t("aprovada")
                  : d.status === "recusada"
                    ? t("recusada")
                    : t("vencida")}
                {d.decidido_em ? ` · ${dataHora(d.decidido_em)}` : ""}
                {d.motivo_decisao ? ` · ${d.motivo_decisao}` : ""}
              </span>
            </article>
          ))}
        </section>
      ) : null}
    </div>
  );
}
