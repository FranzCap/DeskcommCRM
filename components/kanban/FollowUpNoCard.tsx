"use client";

import { useTagDeIdioma } from "@/hooks/i18n/useLocaleDeData";
import { useT } from "@/hooks/i18n/useT";
import { formatarDataDoFollowUp, type FollowUpPendente } from "@/lib/kanban/followup-no-quadro";
import { ClockCountdown } from "@/lib/ui/icons";
import { cn } from "@/lib/utils";

/**
 * O selo de follow-up do card: o follow-up da fila B2B agendado para este
 * negócio, com a data em que ele pode sair.
 *
 * Mora na faixa do dono (④), que já tem altura fixa: o card tem orçamento de
 * altura e não cresce com dado novo (ver o cabeçalho do `KanbanCard`). Some
 * por inteiro sem follow-up pendente — a rota do quadro nem manda o campo.
 *
 * O selo NUNCA é estágio: é só um campo derivado (`followup_pendente`) que a
 * rota anexa ao lead. Quando o follow-up é enviado, o item deixa de ser
 * pendente e o selo some sozinho — e o envio registra `followup_sent` na
 * timeline do card.
 *
 * Cor neutra por padrão (Lei C do card — cor só quando o estado pede): o
 * follow-up agendado é rotina, não urgência. O atraso (data no passado) não
 * muda a cor aqui — quem decide o que é urgente é a fila, não o selo.
 */
export function FollowUpNoCard({ followup }: { followup?: FollowUpPendente }) {
  const t = useT();
  const tag = useTagDeIdioma();
  if (!followup) return null;

  const data = formatarDataDoFollowUp(followup.next_send_at, tag);
  const descricao = `${t("Follow-up agendado para")} ${data}`;

  return (
    <span
      data-testid="selo-followup"
      role="img"
      aria-label={descricao}
      title={descricao}
      className={cn(
        "flex shrink-0 items-center gap-0.5 text-[11px] tabular-nums text-text-muted",
      )}
    >
      <ClockCountdown size={12} aria-hidden />
      {data}
    </span>
  );
}
