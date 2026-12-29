"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { ROTULO_DO_STATUS_DO_ACESSO, type StatusDoAcesso } from "@/lib/solar/vocabulario";

import { CabecalhoSolar, Carregando, ErroAoCarregar, useDataHora } from "./comum";

interface Acesso {
  id: string;
  sistema: string;
  rotulo: string | null;
  url: string | null;
  usuario: string;
  senha_last4: string | null;
  status: StatusDoAcesso;
  revogado_em: string | null;
  created_at: string;
}

interface Registro {
  id: string;
  acesso_id: string;
  quem_kind: string;
  o_que: string;
  detalhe: string | null;
  created_at: string;
}

const CHAVE = ["solar", "acessos"] as const;
const ROTULO_DO_REGISTRO: Record<string, string> = {
  cadastrou: "cadastrou",
  conectou: "conectou",
  usou: "usou",
  revogou: "revogou",
  falhou: "falhou ao usar",
};

export function AcessosClient() {
  const t = useT();
  const dataHora = useDataHora();
  const qc = useQueryClient();
  const [sistema, setSistema] = useState("i.Sales");
  const [usuario, setUsuario] = useState("");
  const [senha, setSenha] = useState("");
  const [url, setUrl] = useState("");

  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () =>
      (
        await apiClient.get<{ data: { acessos: Acesso[]; registros: Registro[] } }>(
          "/api/v1/solar/acessos",
        )
      ).data,
  });

  const invalidar = () => void qc.invalidateQueries({ queryKey: CHAVE });
  const cadastrar = useMutation({
    mutationFn: async () =>
      apiClient.post("/api/v1/solar/acessos", {
        sistema: sistema.trim(),
        usuario: usuario.trim(),
        senha,
        url: url.trim() ? url.trim() : null,
      }),
    onSuccess: () => {
      setSenha("");
      setUsuario("");
      invalidar();
    },
    onError: showApiError,
  });
  const agir = useMutation({
    mutationFn: async (args: { id: string; acao: "conectar" | "revogar" }) =>
      apiClient.patch(`/api/v1/solar/acessos/${args.id}`, { acao: args.acao }),
    onSuccess: invalidar,
    onError: showApiError,
  });

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <CabecalhoSolar
        titulo={t("Acessos")}
        descricao={t(
          "O usuário que a operação usa nos seus sistemas (i.Sales e portais). Crie um usuário só para a operação — nunca a sua senha pessoal.",
        )}
      />
      <p className="rounded-md border bg-card px-4 py-3 text-sm text-text-muted">
        {t(
          "A senha é guardada cifrada e não aparece de novo nesta tela. Revogar apaga a senha na hora.",
        )}
      </p>
      {query.isLoading ? <Carregando /> : null}
      {query.isError ? <ErroAoCarregar /> : null}

      <section className="space-y-3">
        {(query.data?.acessos ?? []).map((a) => (
          <article
            key={a.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4"
          >
            <div>
              <p className="font-medium">
                {a.sistema}
                {a.rotulo ? ` · ${a.rotulo}` : ""}{" "}
                <span className="text-sm font-normal text-text-muted">
                  — {t(ROTULO_DO_STATUS_DO_ACESSO[a.status])}
                </span>
              </p>
              <p className="text-sm text-text-muted">
                {t("Usuário")}: {a.usuario}
                {a.senha_last4 ? ` · ${t("senha termina em")} ${a.senha_last4}` : ""}
                {a.revogado_em ? ` · ${t("revogado em")} ${dataHora(a.revogado_em)}` : ""}
              </p>
            </div>
            {a.status !== "revogado" ? (
              <div className="flex gap-2">
                {a.status === "pendente" ? (
                  <Button
                    size="sm"
                    className="bg-orange-500 text-white hover:bg-orange-600"
                    disabled={agir.isPending}
                    onClick={() => agir.mutate({ id: a.id, acao: "conectar" })}
                  >
                    {t("Marcar conectado")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={agir.isPending}
                  onClick={() => agir.mutate({ id: a.id, acao: "revogar" })}
                >
                  {t("Revogar")}
                </Button>
              </div>
            ) : null}
          </article>
        ))}
        {query.data && query.data.acessos.length === 0 ? (
          <p className="rounded-lg border bg-card p-4 text-sm text-text-muted">
            {t("Nenhum acesso cadastrado ainda. Cadastre o primeiro abaixo.")}
          </p>
        ) : null}
      </section>

      <form
        className="space-y-3 rounded-lg border bg-card p-4"
        onSubmit={(e) => {
          e.preventDefault();
          cadastrar.mutate();
        }}
      >
        <h2 className="font-medium">{t("Cadastrar acesso")}</h2>
        <div className="flex flex-wrap gap-3">
          <div className="space-y-1">
            <Label htmlFor="acesso-sistema">{t("Sistema")}</Label>
            <Input
              id="acesso-sistema"
              value={sistema}
              onChange={(e) => setSistema(e.target.value)}
              required
              maxLength={80}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="acesso-usuario">{t("Usuário da operação")}</Label>
            <Input
              id="acesso-usuario"
              value={usuario}
              onChange={(e) => setUsuario(e.target.value)}
              required
              maxLength={200}
              autoComplete="off"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="acesso-senha">{t("Senha")}</Label>
            <Input
              id="acesso-senha"
              type="password"
              value={senha}
              onChange={(e) => setSenha(e.target.value)}
              required
              maxLength={500}
              autoComplete="new-password"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="acesso-url">{t("Endereço do sistema (opcional)")}</Label>
            <Input
              id="acesso-url"
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://"
            />
          </div>
        </div>
        <Button
          type="submit"
          className="bg-orange-500 text-white hover:bg-orange-600"
          disabled={cadastrar.isPending}
        >
          {t("Cadastrar")}
        </Button>
      </form>

      {(query.data?.registros ?? []).length > 0 ? (
        <section className="space-y-1">
          <h2 className="font-medium">{t("Registro de acessos")}</h2>
          {(query.data?.registros ?? []).map((r) => (
            <p key={r.id} className="text-sm text-text-muted">
              {dataHora(r.created_at)} · {r.quem_kind === "operacao" ? t("Operação") : t("Empresa")}{" "}
              {t(ROTULO_DO_REGISTRO[r.o_que] ?? r.o_que)}
              {r.detalhe ? ` · ${r.detalhe}` : ""}
            </p>
          ))}
        </section>
      ) : null}
    </div>
  );
}
