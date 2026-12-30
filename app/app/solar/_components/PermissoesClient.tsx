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
  ACOES_DO_AGENTE,
  JEITOS,
  NIVEIS,
  ROTULO_DO_JEITO,
  ROTULO_DO_NIVEL,
  permissoesDoJeito,
  type AcaoDoAgente,
  type Jeito,
  type Nivel,
  type PermissoesDoAgente,
} from "@/lib/solar/permissoes";
import { cn } from "@/lib/utils";

import { CabecalhoSolar, Carregando, ErroAoCarregar } from "./comum";

const CHAVE = ["solar", "permissoes"] as const;

export function PermissoesClient() {
  const t = useT();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () =>
      (await apiClient.get<{ data: PermissoesDoAgente }>("/api/v1/solar/permissoes")).data,
  });
  const [rascunho, setRascunho] = useState<PermissoesDoAgente | null>(null);
  const [salvo, setSalvo] = useState(false);

  const atual = rascunho ?? query.data ?? null;

  const salvar = useMutation({
    mutationFn: async (p: PermissoesDoAgente) => apiClient.put("/api/v1/solar/permissoes", p),
    onSuccess: () => {
      setSalvo(true);
      void qc.invalidateQueries({ queryKey: CHAVE });
    },
    onError: showApiError,
  });

  function escolherJeito(jeito: Jeito) {
    if (!atual) return;
    setSalvo(false);
    setRascunho({ ...atual, jeito, acoes: permissoesDoJeito(jeito) });
  }

  function mudarAcao(acao: AcaoDoAgente, nivel: Nivel) {
    if (!atual) return;
    setSalvo(false);
    setRascunho({ ...atual, jeito: null, acoes: { ...atual.acoes, [acao]: nivel } });
  }

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Permissões do robô")}
        descricao={t(
          "Até onde o robô vai sozinho. O que estiver em pergunta antes vira uma decisão para você aprovar ou recusar.",
        )}
      />
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}
      {atual ? (
        <>
          <section className="grid gap-3 md:grid-cols-3">
            {JEITOS.map((jeito) => (
              <button
                key={jeito}
                type="button"
                onClick={() => escolherJeito(jeito)}
                aria-pressed={atual.jeito === jeito}
                className={cn(
                  "rounded-lg border bg-card p-4 text-left transition-colors",
                  atual.jeito === jeito
                    ? "border-orange-500 ring-1 ring-orange-500"
                    : "hover:bg-accent/50",
                )}
              >
                <p className="font-medium">{t(ROTULO_DO_JEITO[jeito].titulo)}</p>
                <p className="mt-1 text-sm text-text-muted">
                  {t(ROTULO_DO_JEITO[jeito].descricao)}
                </p>
              </button>
            ))}
          </section>

          <section className="space-y-2">
            {ACOES_DO_AGENTE.map((acao) => (
              <div
                key={acao.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3"
              >
                <div className="min-w-56">
                  <p className="text-sm font-medium">{t(acao.rotulo)}</p>
                  <p className="text-xs text-text-muted">{t(acao.descricao)}</p>
                </div>
                <div className="flex gap-1" role="group" aria-label={t(acao.rotulo)}>
                  {NIVEIS.map((nivel) => (
                    <Button
                      key={nivel}
                      size="sm"
                      variant={atual.acoes[acao.id] === nivel ? "default" : "outline"}
                      className={
                        atual.acoes[acao.id] === nivel
                          ? "bg-orange-500 text-white hover:bg-orange-600"
                          : ""
                      }
                      onClick={() => mudarAcao(acao.id, nivel)}
                    >
                      {t(ROTULO_DO_NIVEL[nivel])}
                    </Button>
                  ))}
                </div>
              </div>
            ))}
          </section>

          <section className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-4">
            <div className="space-y-1">
              <Label htmlFor="limite-desconto">{t("Limite de desconto do robô (%)")}</Label>
              <Input
                id="limite-desconto"
                type="number"
                min={0}
                max={100}
                className="w-32"
                value={atual.limite_desconto_percentual ?? ""}
                placeholder={t("Sem limite salvo")}
                onChange={(e) => {
                  setSalvo(false);
                  const valor = e.target.value === "" ? null : Number(e.target.value);
                  setRascunho({ ...atual, limite_desconto_percentual: valor });
                }}
              />
              <p className="text-xs text-text-muted">
                {t(
                  "Acima desse percentual, o robô pergunta antes — mesmo que o desconto esteja liberado.",
                )}
              </p>
            </div>
            <Button
              className="bg-orange-500 text-white hover:bg-orange-600"
              disabled={salvar.isPending}
              onClick={() => salvar.mutate(atual)}
            >
              {t("Salvar permissões")}
            </Button>
            {salvo ? <p className="text-sm text-text-muted">{t("Salvo.")}</p> : null}
          </section>
        </>
      ) : null}
    </div>
  );
}
