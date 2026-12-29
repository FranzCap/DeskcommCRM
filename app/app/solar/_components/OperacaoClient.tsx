"use client";

import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useActiveOrg } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { useRealtimeChannel } from "@/hooks/realtime/useRealtimeChannel";
import { apiClient } from "@/lib/api/client";
import { cn } from "@/lib/utils";

import { CabecalhoSolar, Carregando, ErroAoCarregar, useDataHora } from "./comum";

interface Mensagem {
  id: string;
  autor_kind: "empresa" | "operacao";
  corpo: string;
  created_at: string;
}

const CHAVE = ["solar", "operacao"] as const;

export function OperacaoClient() {
  const t = useT();
  const dataHora = useDataHora();
  const qc = useQueryClient();
  const org = useActiveOrg();
  const [texto, setTexto] = useState("");

  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () => (await apiClient.get<{ data: Mensagem[] }>("/api/v1/solar/operacao")).data,
  });

  const aoMudar = useCallback(() => {
    void qc.invalidateQueries({ queryKey: CHAVE });
  }, [qc]);
  useRealtimeChannel({
    name: org ? `solar-operacao-${org.orgId}` : "solar-operacao-desligado",
    postgresChanges: org
      ? {
          event: "INSERT",
          schema: "public",
          table: "solar_operacao_mensagens",
          filter: `organization_id=eq.${org.orgId}`,
        }
      : undefined,
    onChange: aoMudar,
    enabled: !!org,
  });

  const enviar = useMutation({
    mutationFn: async (corpo: string) => apiClient.post("/api/v1/solar/operacao", { corpo }),
    onSuccess: () => {
      setTexto("");
      aoMudar();
    },
    onError: showApiError,
  });

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Operação")}
        descricao={t(
          "Conversa direta com a operação que cuida da sua empresa: pedido, documento e decisão.",
        )}
      />
      <p className="rounded-md border border-orange-500/40 bg-orange-500/10 px-4 py-3 text-sm">
        {t(
          "Senha e código nunca vão neste chat. Acesso a sistema externo fica na tela Acessos, cifrado.",
        )}
      </p>
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}
      <section className="flex-1 space-y-2">
        {(query.data ?? []).length === 0 && !query.isLoading ? (
          <p className="rounded-lg border bg-card p-4 text-sm text-text-muted">
            {t("Nenhuma mensagem ainda. Escreva o primeiro pedido abaixo.")}
          </p>
        ) : null}
        {(query.data ?? []).map((m) => (
          <div
            key={m.id}
            className={cn(
              "max-w-[80%] rounded-lg border p-3 text-sm",
              m.autor_kind === "empresa"
                ? "ml-auto border-orange-500/40 bg-orange-500/10"
                : "bg-card",
            )}
          >
            <p className="text-xs font-medium tracking-wide text-text-muted uppercase">
              {m.autor_kind === "empresa" ? t("Você") : t("Operação")} · {dataHora(m.created_at)}
            </p>
            <p className="mt-1 whitespace-pre-wrap">{m.corpo}</p>
          </div>
        ))}
      </section>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (texto.trim()) enviar.mutate(texto.trim());
        }}
      >
        <Textarea
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          placeholder={t("Escreva para a operação…")}
          aria-label={t("Mensagem para a operação")}
          rows={2}
          maxLength={4000}
        />
        <Button
          type="submit"
          className="bg-orange-500 text-white hover:bg-orange-600"
          disabled={enviar.isPending || !texto.trim()}
        >
          {t("Enviar")}
        </Button>
      </form>
    </div>
  );
}
