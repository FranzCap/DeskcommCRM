"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { RegrasDeVisita } from "@/lib/solar/agenda";
import { cn } from "@/lib/utils";

import { CabecalhoSolar, Carregando, ErroAoCarregar, useDataHora } from "./comum";

const CHAVE = ["solar", "agenda"] as const;

interface EstadoDaAgenda {
  regras: RegrasDeVisita;
  proximo_horario_livre: { inicio: string; fim: string } | null;
  compromissos_no_horizonte: number;
}

export function AgendaVisitasClient() {
  const t = useT();
  const dataHora = useDataHora();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () =>
      (await apiClient.get<{ data: EstadoDaAgenda }>("/api/v1/solar/agenda")).data,
  });
  const [regras, setRegras] = useState<RegrasDeVisita | null>(null);
  const [salvo, setSalvo] = useState(false);

  const atuais = regras ?? query.data?.regras ?? null;

  const salvar = useMutation({
    mutationFn: async (r: RegrasDeVisita) => apiClient.put("/api/v1/solar/agenda", r),
    onSuccess: () => {
      setSalvo(true);
      void qc.invalidateQueries({ queryKey: CHAVE });
    },
    onError: showApiError,
  });

  function mudar(patch: Partial<RegrasDeVisita>) {
    if (!atuais) return;
    setSalvo(false);
    setRegras({ ...atuais, ...patch });
  }

  const numero = (
    rotulo: string,
    valor: number,
    aoMudar: (n: number) => void,
    min: number,
    max: number,
  ) => (
    <div className="space-y-1">
      <Label>{rotulo}</Label>
      <Input
        type="number"
        min={min}
        max={max}
        className="w-28"
        value={valor}
        onChange={(e) => aoMudar(Number(e.target.value))}
      />
    </div>
  );

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Visitas")}
        descricao={t(
          "As regras que o robô segue para marcar visita sozinho. Fora da regra, ele pergunta antes.",
        )}
      />
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}
      {atuais ? (
        <>
          <section className="space-y-4 rounded-lg border bg-card p-4">
            <div className="space-y-1">
              <Label>{t("Dias em que o robô marca visita")}</Label>
              <div className="flex flex-wrap gap-1">
                {[t("Dom"), t("Seg"), t("Ter"), t("Qua"), t("Qui"), t("Sex"), t("Sáb")].map(
                  (dia, indice) => {
                    const ligado = atuais.dias.includes(indice);
                    return (
                      <Button
                        key={dia}
                        size="sm"
                        variant={ligado ? "default" : "outline"}
                        aria-pressed={ligado}
                        className={cn(ligado && "bg-orange-500 text-white hover:bg-orange-600")}
                        onClick={() =>
                          mudar({
                            dias: ligado
                              ? atuais.dias.filter((d) => d !== indice)
                              : [...atuais.dias, indice].sort(),
                          })
                        }
                      >
                        {dia}
                      </Button>
                    );
                  },
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-4">
              <div className="space-y-1">
                <Label htmlFor="visita-inicio">{t("Primeira visita a partir de")}</Label>
                <Input
                  id="visita-inicio"
                  type="time"
                  className="w-32"
                  value={atuais.inicio}
                  onChange={(e) => mudar({ inicio: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="visita-fim">{t("Última visita termina até")}</Label>
                <Input
                  id="visita-fim"
                  type="time"
                  className="w-32"
                  value={atuais.fim}
                  onChange={(e) => mudar({ fim: e.target.value })}
                />
              </div>
              {numero(
                t("Duração da visita (min)"),
                atuais.duracao_minutos,
                (n) => mudar({ duracao_minutos: n }),
                15,
                480,
              )}
              {numero(
                t("Deslocamento entre visitas (min)"),
                atuais.deslocamento_minutos,
                (n) => mudar({ deslocamento_minutos: n }),
                0,
                240,
              )}
              {numero(
                t("Máximo de visitas por dia"),
                atuais.teto_por_dia,
                (n) => mudar({ teto_por_dia: n }),
                1,
                20,
              )}
              {numero(
                t("Antecedência mínima (horas)"),
                atuais.antecedencia_minima_horas,
                (n) => mudar({ antecedencia_minima_horas: n }),
                0,
                168,
              )}
            </div>
            <div className="flex items-center gap-3">
              <Button
                className="bg-orange-500 text-white hover:bg-orange-600"
                disabled={salvar.isPending || atuais.dias.length === 0}
                onClick={() => salvar.mutate(atuais)}
              >
                {t("Salvar regras")}
              </Button>
              {salvo ? <p className="text-sm text-text-muted">{t("Salvo.")}</p> : null}
            </div>
          </section>
          <section className="rounded-lg border bg-card p-4 text-sm">
            <p className="font-medium">{t("Próximo horário livre com essas regras")}</p>
            <p className="mt-1 text-text-muted">
              {query.data?.proximo_horario_livre
                ? `${dataHora(query.data.proximo_horario_livre.inicio)} – ${dataHora(query.data.proximo_horario_livre.fim)}`
                : t("Nenhum horário livre nos próximos dias com essas regras.")}
            </p>
            <Link
              href="/app/agenda"
              className="mt-2 inline-block text-orange-600 underline dark:text-orange-400"
            >
              {t("Ver a agenda completa")}
            </Link>
          </section>
        </>
      ) : null}
    </div>
  );
}
