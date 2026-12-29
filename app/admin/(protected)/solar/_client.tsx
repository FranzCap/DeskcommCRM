"use client";

/**
 * Painel do operador solar: as empresas que precisam de atenção agora —
 * decisão pendente/vencida, WhatsApp com problema, proposta aguardando e
 * financiamento parado — e o chat com a empresa escolhida.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { cn } from "@/lib/utils";

interface Empresa {
  organization_id: string;
  nome: string;
  decisoes_pendentes: number;
  decisoes_vencidas: number;
  sessoes_com_problema: { nome: string | null; status: string }[];
  propostas_aguardando: number;
  financiamentos_parados: number;
}

interface Mensagem {
  id: string;
  autor_kind: "empresa" | "operacao";
  corpo: string;
  created_at: string;
}

export function SolarOperadorClient() {
  const t = useT();
  const qc = useQueryClient();
  const [empresaId, setEmpresaId] = useState<string | null>(null);
  const [texto, setTexto] = useState("");

  const visao = useQuery({
    queryKey: ["admin", "solar"],
    queryFn: async () =>
      (
        await apiClient.get<{ data: { empresas: Empresa[]; total_de_empresas: number } }>(
          "/api/v1/admin/solar",
        )
      ).data,
    refetchInterval: 60_000,
  });

  const conversa = useQuery({
    queryKey: ["admin", "solar", "operacao", empresaId],
    enabled: !!empresaId,
    queryFn: async () =>
      (
        await apiClient.get<{ data: Mensagem[] }>(
          `/api/v1/admin/solar/operacao?organization_id=${empresaId}`,
        )
      ).data,
  });

  const enviar = useMutation({
    mutationFn: async () =>
      apiClient.post("/api/v1/admin/solar/operacao", {
        organization_id: empresaId,
        corpo: texto.trim(),
      }),
    onSuccess: () => {
      setTexto("");
      void qc.invalidateQueries({ queryKey: ["admin", "solar", "operacao", empresaId] });
    },
    onError: showApiError,
  });

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">{t("Solar — operação")}</h1>
        <p className="text-sm text-text-muted">
          {t(
            "Empresas que precisam de atenção: decisão esperando, WhatsApp com problema, proposta aguardando e financiamento parado.",
          )}
        </p>
      </header>
      {visao.isLoading ? <p className="text-sm text-text-muted">{t("Carregando…")}</p> : null}
      {visao.isError ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          {t(
            "Não foi possível carregar agora. Recarregue a página; se continuar, fale com a operação.",
          )}
        </p>
      ) : null}
      {visao.data && visao.data.empresas.length === 0 ? (
        <p className="rounded-lg border bg-card p-4 text-sm text-text-muted">
          {t("Nenhuma empresa pedindo atenção agora.")}
        </p>
      ) : null}
      <section className="space-y-3">
        {(visao.data?.empresas ?? []).map((e) => (
          <article key={e.organization_id} className="rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-medium">{e.nome}</h2>
              <Button
                size="sm"
                variant={empresaId === e.organization_id ? "default" : "outline"}
                className={
                  empresaId === e.organization_id
                    ? "bg-orange-500 text-white hover:bg-orange-600"
                    : ""
                }
                onClick={() =>
                  setEmpresaId(empresaId === e.organization_id ? null : e.organization_id)
                }
              >
                {t("Falar com a empresa")}
              </Button>
            </div>
            <ul className="mt-2 space-y-1 text-sm text-text-muted">
              {e.decisoes_pendentes > 0 ? (
                <li>
                  {e.decisoes_pendentes} {t("decisões pendentes")}
                  {e.decisoes_vencidas > 0 ? ` (${e.decisoes_vencidas} ${t("vencidas")})` : ""}
                </li>
              ) : null}
              {e.sessoes_com_problema.map((s, i) => (
                <li key={i}>
                  {t("WhatsApp com problema")}: {s.nome ?? t("sem nome")} — {s.status}
                </li>
              ))}
              {e.propostas_aguardando > 0 ? (
                <li>
                  {e.propostas_aguardando} {t("propostas aguardando resposta")}
                </li>
              ) : null}
              {e.financiamentos_parados > 0 ? (
                <li>
                  {e.financiamentos_parados} {t("financiamentos parados há mais de 3 dias")}
                </li>
              ) : null}
            </ul>
            {empresaId === e.organization_id ? (
              <div className="mt-4 space-y-2 border-t pt-3">
                {(conversa.data ?? []).map((m) => (
                  <div
                    key={m.id}
                    className={cn(
                      "max-w-[80%] rounded-lg border p-3 text-sm",
                      m.autor_kind === "operacao"
                        ? "ml-auto border-orange-500/40 bg-orange-500/10"
                        : "bg-background",
                    )}
                  >
                    <p className="text-xs font-medium tracking-wide text-text-muted uppercase">
                      {m.autor_kind === "operacao" ? t("Operação") : t("Empresa")}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap">{m.corpo}</p>
                  </div>
                ))}
                <form
                  className="flex items-end gap-2"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    if (texto.trim()) enviar.mutate();
                  }}
                >
                  <Textarea
                    value={texto}
                    onChange={(ev) => setTexto(ev.target.value)}
                    placeholder={t("Escreva para a empresa…")}
                    aria-label={t("Mensagem para a empresa")}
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
            ) : null}
          </article>
        ))}
      </section>
    </div>
  );
}
