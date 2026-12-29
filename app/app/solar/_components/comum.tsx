"use client";

/**
 * Peças comuns das telas solares: cabeçalho com as portas do produto solar,
 * dinheiro e data no formato da empresa. Grafite + laranja do protótipo
 * aprovado, sobre os tokens do tema (a cor da empresa continua mandando no
 * resto da interface).
 */
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useTagDeIdioma } from "@/hooks/i18n/useLocaleDeData";
import { useT } from "@/hooks/i18n/useT";
import { cn } from "@/lib/utils";

const PORTAS = [
  { href: "/app/solar", rotulo: "Painel" },
  { href: "/app/solar/decisoes", rotulo: "Decisões" },
  { href: "/app/solar/permissoes", rotulo: "Permissões do robô" },
  { href: "/app/solar/agenda", rotulo: "Visitas" },
  { href: "/app/solar/operacao", rotulo: "Operação" },
  { href: "/app/solar/acessos", rotulo: "Acessos" },
  { href: "/app/solar/financiamentos", rotulo: "Financiamentos" },
] as const;

export function CabecalhoSolar({ titulo, descricao }: { titulo: string; descricao: string }) {
  const t = useT();
  const pathname = usePathname();
  return (
    <header className="space-y-3">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{titulo}</h1>
        <p className="text-sm text-text-muted">{descricao}</p>
      </div>
      <nav className="flex flex-wrap gap-1" aria-label={t("Telas do produto solar")}>
        {PORTAS.map((porta) => {
          const ativa = pathname === porta.href;
          return (
            <Link
              key={porta.href}
              href={porta.href}
              aria-current={ativa ? "page" : undefined}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm transition-colors",
                ativa
                  ? "bg-orange-500 font-medium text-white"
                  : "text-text-muted hover:bg-accent hover:text-foreground",
              )}
            >
              {t(porta.rotulo)}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}

export function dinheiro(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

/** Data e hora no idioma da empresa — nunca "pt-BR" fixo. */
export function useDataHora(): (iso: string | null | undefined) => string {
  const tag = useTagDeIdioma();
  return (iso) => {
    if (!iso) return "—";
    return new Intl.DateTimeFormat(tag, {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  };
}

export function Carregando() {
  const t = useT();
  return <p className="text-sm text-text-muted">{t("Carregando…")}</p>;
}

export function ErroAoCarregar() {
  const t = useT();
  return (
    <p className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
      {t(
        "Não foi possível carregar agora. Recarregue a página; se continuar, fale com a operação.",
      )}
    </p>
  );
}
