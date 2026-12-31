import type pg from "pg";

import { canalDaCampanha } from "./canal-da-campanha";

/**
 * A PORTA ÚNICA DE LIGAR CAMPANHA (dono, 28/dez/2026).
 *
 * Antes, cinco autoridades escreviam `status='running'`: a tela
 * (start/resume), a retomada da janela, a retomada por WhatsApp, o
 * sync FraLib (`queue.enabled=true` ligava direto, sem olhar o canal)
 * e o vigia FraLib (que lê o canal real). Pausa do dono podia ser
 * desfeita, campanha ligava com canal arquivado/compartilhado e
 * ninguém sabia quem tinha ligado.
 *
 * A verdade agora:
 * - Painel/sync gravam INTENÇÃO, nunca `running`: `enabled=true` vira
 *   `paused` + marca `pausada_por_falta_de_whatsapp` (aguardando a
 *   porta); `enabled=false`/botão de pausa = pausa do dono, SEM marca,
 *   e nenhuma automação desfaz.
 * - Quem escreve `running` é só esta porta, chamada pelo tick
 *   (retomadas) e pela tela (start/resume do dono presente). O vigia
 *   FraLib lê o canal real e sincroniza `channel_sessions` + intenção;
 *   ele não escreve `running`.
 * - A porta confere, na hora de ligar: campanha não arquivada, canal
 *   existe, NÃO arquivado, `WORKING`, com telefone, telefone NÃO
 *   compartilhado com outra organização (número compartilhado nunca
 *   roda SDR — tenant 6 no número central é o caso medido; só conta
 *   sessão VIVA da outra conta: WORKING/STARTING/SCAN_QR_CODE. Sessão
 *   morta antiga do mesmo número, FAILED desde 14/dez, travou o
 *   tenant 6 sem abordagem desde 28/dez mesmo com o 9684 WORKING) e nenhum
 *   outro `running` no mesmo canal.
 */

export type MotivoParaNaoLigar =
  | "campanha_arquivada"
  | "sem_canal"
  | "canal_arquivado"
  | "canal_nao_working"
  | "canal_sem_telefone"
  | "numero_compartilhado"
  | "canal_ocupado";

export const MOTIVO_DA_ESPERA: Record<MotivoParaNaoLigar, string> = {
  campanha_arquivada: "Campanha arquivada não liga. Desarquive antes.",
  sem_canal: "Campanha sem número de WhatsApp conectado.",
  canal_arquivado:
    "O WhatsApp desta campanha está arquivado. Ela volta sozinha quando o número for reconectado.",
  canal_nao_working:
    "O WhatsApp desta campanha está desconectado. Ela volta sozinha quando o número for reconectado.",
  canal_sem_telefone:
    "O WhatsApp desta campanha está sem número. Ela volta sozinha quando o número for reconectado.",
  numero_compartilhado:
    "Este número já é usado por outra conta. A campanha fica pausada até conectar um número próprio.",
  canal_ocupado:
    "O número está com outra campanha em andamento. Ela retoma sozinha quando o número ficar livre.",
};

type LinhaDaPorta = {
  config: unknown;
  channel_session_id: string | null;
  canal_status: string | null;
  canal_arquivado: boolean | null;
  canal_telefone: string | null;
  numero_compartilhado: boolean;
  outro_running: boolean;
};

/**
 * Por que esta campanha NÃO pode ligar agora — ou `null` se pode.
 * Leitura só; quem escreve é `ligarCampanhaPelaPorta`.
 */
export async function motivoParaNaoLigar(
  db: pg.PoolClient | pg.Pool,
  org: string,
  campaignId: string,
  channelSessionId?: string | null,
): Promise<MotivoParaNaoLigar | null> {
  const { rows } = await db.query<LinhaDaPorta>(
    `select c.config, c.channel_session_id,
            s.status as canal_status,
            (s.archived_at is not null) as canal_arquivado,
            s.phone_number as canal_telefone,
            exists (
              select 1 from channel_sessions outra
               where outra.phone_number is not null
                 and outra.phone_number = s.phone_number
                 and outra.organization_id <> c.organization_id
                 and outra.archived_at is null
                 and outra.status in ('WORKING', 'STARTING', 'SCAN_QR_CODE')
            ) as numero_compartilhado,
            exists (
              select 1 from prospecting_campaigns o
               where o.organization_id = c.organization_id
                 and o.channel_session_id = coalesce($3::uuid, c.channel_session_id)
                 and o.status = 'running' and o.id <> c.id
            ) as outro_running
       from prospecting_campaigns c
       left join channel_sessions s
         on s.id = coalesce($3::uuid, c.channel_session_id)
        and s.organization_id = c.organization_id
      where c.organization_id = $1 and c.id = $2`,
    [org, campaignId, channelSessionId ?? null],
  );
  const linha = rows[0];
  if (!linha) return "sem_canal";
  const arquivadaEm = (linha.config as { arquivada_em?: unknown } | null)?.arquivada_em;
  if (typeof arquivadaEm === "string" && arquivadaEm !== "") return "campanha_arquivada";
  const canalId = channelSessionId ?? canalDaCampanha(linha);
  if (!canalId || linha.canal_status === null) return "sem_canal";
  if (linha.canal_arquivado) return "canal_arquivado";
  if (linha.canal_status !== "WORKING") return "canal_nao_working";
  if (!linha.canal_telefone) return "canal_sem_telefone";
  if (linha.numero_compartilhado) return "numero_compartilhado";
  if (linha.outro_running) return "canal_ocupado";
  return null;
}

/**
 * Liga a campanha SE a porta deixar. É o único UPDATE para `running`
 * das retomadas/intenções; start/resume da tela chamam a mesma porta
 * (com `exigirMarca: false`, porque o dono está presente apertando).
 *
 * `exigirMarca` (tick): só liga quem está `paused`/`draft` COM marca
 * de espera — pausa do dono (sem marca) nunca é desfeita aqui, e a
 * marca volta no WHERE para a pausa que chega no meio da corrida
 * vencer. Devolve o motivo quando não ligou (espera nomeada, nunca
 * silêncio).
 */
export async function ligarCampanhaPelaPorta(
  db: pg.PoolClient,
  org: string,
  campaignId: string,
  opts: { exigirMarca: boolean; channelSessionId?: string | null },
): Promise<{ ligou: boolean; motivo: MotivoParaNaoLigar | "pausa_do_dono" | null }> {
  const motivo = await motivoParaNaoLigar(db, org, campaignId, opts.channelSessionId);
  if (motivo !== null) return { ligou: false, motivo };
  const { rows } = await db.query<{ id: string }>(
    `update prospecting_campaigns
        set status='running',
            pausada_pela_janela=false,
            pausada_por_falta_de_whatsapp=false,
            error=null,
            channel_down_since=null,
            channel_session_id=coalesce($3::uuid, channel_session_id),
            next_send_at=greatest(next_send_at, now()+interval '1 minute'),
            updated_at=now()
      where organization_id=$1 and id=$2
        and status in ('paused','draft')
        and ($4::boolean = false or pausada_pela_janela or pausada_por_falta_de_whatsapp)
      returning id`,
    [org, campaignId, opts.channelSessionId ?? null, opts.exigirMarca],
  );
  if (rows.length === 0) return { ligou: false, motivo: "pausa_do_dono" };
  return { ligou: true, motivo: null };
}
