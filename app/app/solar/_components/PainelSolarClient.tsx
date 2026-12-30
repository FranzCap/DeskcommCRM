"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";

import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { PainelSolar } from "@/lib/solar/kpi";

import { CabecalhoSolar, Carregando, ErroAoCarregar, dinheiro } from "./comum";

export function PainelSolarClient() {
  const t = useT();
  const query = useQuery({
    queryKey: ["solar", "painel"],
    queryFn: async () => (await apiClient.get<{ data: PainelSolar }>("/api/v1/solar/painel")).data,
    refetchInterval: 60_000,
  });

  const cartoes = query.data
    ? [
        { rotulo: "Leads hoje", valor: String(query.data.leads_hoje) },
        { rotulo: "Em conversa", valor: String(query.data.em_conversa) },
        { rotulo: "Propostas apresentadas", valor: String(query.data.propostas_apresentadas) },
        { rotulo: "Financiamentos aprovados", valor: String(query.data.financiamentos_aprovados) },
        { rotulo: "Valor em negociação", valor: dinheiro(query.data.valor_em_negociacao_cents) },
      ]
    : [];

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Painel solar")}
        descricao={t(
          "Os números da sua operação hoje, contados no mesmo funil que você acompanha.",
        )}
      />
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}
      {query.data ? (
        <>
          <section className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {cartoes.map((cartao) => (
              <div key={cartao.rotulo} className="rounded-lg border bg-card p-4">
                <p className="text-xs tracking-wide text-text-muted uppercase">
                  {t(cartao.rotulo)}
                </p>
                <p className="mt-1 text-3xl font-semibold tracking-tight">{cartao.valor}</p>
              </div>
            ))}
          </section>
          <section className="rounded-lg border border-orange-500/40 bg-orange-500/10 p-4">
            <p className="text-xs font-medium tracking-wide text-orange-600 uppercase dark:text-orange-400">
              {t("Próximo passo")}
            </p>
            <p className="mt-1 text-sm">{t(query.data.proximo_passo.texto)}</p>
            <Link
              href={query.data.proximo_passo.href}
              className="mt-3 inline-flex rounded-md bg-orange-500 px-4 py-2 text-sm font-medium text-white hover:bg-orange-600"
            >
              {t("Ir agora")}
            </Link>
          </section>
          <section className="grid gap-3 md:grid-cols-3">
            <Link href="/app/kanban" className="rounded-lg border bg-card p-4 hover:bg-accent/50">
              <p className="font-medium">{t("Funil de leads")}</p>
              <p className="text-sm text-text-muted">
                {t("Quem chegou, em que etapa está e quanto vale.")}
              </p>
            </Link>
            <Link href="/app/inbox" className="rounded-lg border bg-card p-4 hover:bg-accent/50">
              <p className="font-medium">{t("Conversas")}</p>
              <p className="text-sm text-text-muted">
                {t("O robô atendendo no WhatsApp, e você junto quando quiser.")}
              </p>
            </Link>
            <Link href="/app/agenda" className="rounded-lg border bg-card p-4 hover:bg-accent/50">
              <p className="font-medium">{t("Agenda de visitas")}</p>
              <p className="text-sm text-text-muted">
                {t("As visitas marcadas, suas e da equipe.")}
              </p>
            </Link>
          </section>
        </>
      ) : null}
    </div>
  );
}
