/**
 * A CAMPANHA SEGUE O WHATSAPP DELA (decisão do usuário, 03/dez/2026).
 *
 * A RÉGUA: sem WhatsApp conectado, a campanha fica DESLIGADA; conectou, ela
 * LIGA AUTOMÁTICA — assim nenhum lead é queimado. "Desligada" aqui é a pausa
 * do sistema (`status='paused'` com a marca abaixo); "ligada" é `running`.
 *
 * POR QUE A MARCA, E NÃO SÓ O MOTIVO: a pausa MANUAL do tenant (botão no
 * admin) e a pausa AUTOMÁTICA (sem WhatsApp) caem no mesmo `status='paused'`
 * e no mesmo `error` da tela. Sem uma marca separada, o tick não distingue
 * as duas — e ou nunca religa nada, ou desfaz a pausa de quem apertou o
 * botão. `pausada_por_falta_de_whatsapp` é o que separa as duas: só a
 * automática volta sozinha. É o MESMO desenho de `pausada_pela_janela`
 * (`./janela-da-campanha.ts`), com a mesma invariante: a marca só é
 * verdadeira enquanto a campanha está pausada — quem a grava é o UPDATE da
 * pausa (que exige `running`) e quem a limpa é todo caminho que devolve a
 * campanha a `running` (início, retomada, arquivamento).
 *
 * O QUE É "SEM WHATSAPP" AQUI: a sessão precisa de HUMANO para voltar —
 * `SCAN_QR_CODE` (alguém precisa ler o QR no celular), `FAILED` (o número
 * caiu de vez) ou sessão inexistente/arquivada. `STARTING` e `STOPPED` ficam
 * DE FORA de propósito: são os estados que voltam sozinhos (o vigia religa
 * `STOPPED` em ≤60 s) e é por isso que eles ADIAM o envio em vez de pausar
 * a campanha — é a mesma régua de `canalReconectando` (`./store.ts`, issue
 * #3073). Pausar por um soluço de segundos seria reintroduzir o defeito que
 * o teto de 30 minutos corrigiu. Enquanto a sessão reconecta, a GUARDA DA
 * FILA (`reservarProximoItemFilaB2B`, `./fila-b2b-store.ts`) garante que
 * nenhum item seja tocado — e, passado o teto, a pausa do teto grava ESTA
 * marca, então a volta também é automática.
 *
 * ONDE RODA: no tick, logo depois da pausa/retomada da janela e antes da
 * seleção de envio (`worker.ts`) — a mesma ordem, pelo mesmo motivo: a
 * pausa libera o número e a retomada só acontece com o número livre
 * (`assertCanalLivre`).
 */
import type pg from "pg";

import { janelaDa, janelaDaCampanhaAberta } from "./janela-da-campanha";
import { ligarCampanhaPelaPorta, MOTIVO_DA_ESPERA } from "./porta-da-campanha";

/**
 * O motivo gravado quando a campanha pausa por falta de WhatsApp.
 *
 * Texto FIXO, sem interpolação: a tela traduz `error` por `t(erro)`, cuja chave
 * é o texto em português — uma frase montada com nome e hora não teria como
 * ganhar espanhol e sairia crua para quem opera em espanhol.
 */
export const MOTIVO_DA_PAUSA_SEM_WHATSAPP =
  "O WhatsApp desta campanha está desconectado. Ela volta sozinha quando o número for reconectado.";

/**
 * A sessão precisa de HUMANO para voltar? `true` = `SCAN_QR_CODE`, `FAILED`
 * ou sessão inexistente/arquivada. `STARTING` e `STOPPED` voltam sozinhos e
 * NÃO pausam aqui — eles adiam o envio pelo teto de 30 minutos (#3073).
 */
export function sessaoPrecisaDeHumano(status: string | null): boolean {
  return status === null || status === "SCAN_QR_CODE" || status === "FAILED";
}

type LinhaComSessao = {
  id: string;
  name: string;
  config: unknown;
  channel_session_id?: string | null;
  status: string | null;
};

/**
 * PAUSA as campanhas `running` sem WhatsApp conectado. É o MESMO caminho de
 * pausa da tela (rota `pause`): `status='paused'` + motivo em `error`. A
 * diferença é a marca `pausada_por_falta_de_whatsapp`, que é o que autoriza
 * a volta automática quando o número voltar.
 *
 * A pausa MANUAL do tenant nunca chega aqui com a marca: o UPDATE exige
 * `status='running'`, e quem já está pausado (pelo botão, pela janela ou
 * pelo teto) não é tocado.
 */
export async function pausarCampanhasSemWhatsapp(
  db: pg.PoolClient,
  org: string,
): Promise<Array<{ id: string; name: string }>> {
  // Canal arquivado e número compartilhado com outra organização
  // também pausam (porta única, 28/dez): arquivado nunca envia e
  // número de outra conta nunca roda SDR — a marca fica, então ao
  // conectar número próprio a porta religa sozinha. Só conta sessão
  // VIVA da outra conta (WORKING/STARTING/SCAN_QR_CODE): sessão morta
  // antiga do mesmo número não é compartilhamento (tenant 6, 31/dez).
  const { rows } = await db.query<LinhaComSessao & { motivo: string | null }>(
    `select c.id, c.name, s.status,
            case
              when s.archived_at is not null then 'canal_arquivado'
              when exists (
                select 1 from channel_sessions outra
                 where outra.phone_number is not null
                   and outra.phone_number = s.phone_number
                   and outra.organization_id <> c.organization_id
                   and outra.archived_at is null
                   and outra.status in ('WORKING', 'STARTING', 'SCAN_QR_CODE')
              ) then 'numero_compartilhado'
              else null
            end as motivo
       from prospecting_campaigns c
       left join channel_sessions s on s.id = c.channel_session_id and s.organization_id = c.organization_id
      where c.organization_id = $1 and c.status = 'running'`,
    [org],
  );
  const pausadas: Array<{ id: string; name: string }> = [];
  for (const linha of rows) {
    const motivo =
      linha.motivo === "canal_arquivado"
        ? MOTIVO_DA_ESPERA.canal_arquivado
        : linha.motivo === "numero_compartilhado"
          ? MOTIVO_DA_ESPERA.numero_compartilhado
          : sessaoPrecisaDeHumano(linha.status)
            ? MOTIVO_DA_PAUSA_SEM_WHATSAPP
            : null;
    if (!motivo) continue;
    const mudou = await db.query<{ id: string }>(
      "update prospecting_campaigns set status='paused',pausada_por_falta_de_whatsapp=true,error=$3,updated_at=now() where organization_id=$1 and id=$2 and status='running' returning id",
      [org, linha.id, motivo],
    );
    if (mudou.rows.length) pausadas.push({ id: linha.id, name: linha.name });
  }
  return pausadas;
}

/**
 * RETOMA as campanhas aguardando a porta (marca de espera) — quem
 * escreve `running` é só a porta única (`porta-da-campanha.ts`), que
 * confere canal arquivado, WORKING, telefone próprio e canal livre.
 * Pausa do dono (sem marca) nunca entra aqui. A janela própria da
 * campanha (se tem) também precisa estar aberta.
 */
export async function retomarCampanhasComWhatsapp(
  db: pg.PoolClient,
  org: string,
  now: Date,
  timezone: string,
): Promise<{ retomadas: string[]; esperando: string[] }> {
  const { rows } = await db.query<LinhaComSessao>(
    "select id,name,config,channel_session_id from prospecting_campaigns where organization_id=$1 and pausada_por_falta_de_whatsapp and status in ('paused','draft') and coalesce(config->>'arquivada_em','') = '' order by next_send_at asc, id asc",
    [org],
  );
  const retomadas: string[] = [];
  const esperando: string[] = [];
  for (const linha of rows) {
    const janela = janelaDa(linha.config);
    if (janela && !janelaDaCampanhaAberta(now, janela, timezone)) continue;
    const resultado = await ligarCampanhaPelaPorta(db, org, linha.id, { exigirMarca: true });
    if (resultado.ligou) {
      retomadas.push(linha.id);
    } else if (resultado.motivo && resultado.motivo !== "pausa_do_dono") {
      // Espera NOMEADA no cartão, nunca silêncio nem loop de erro.
      await db.query(
        "update prospecting_campaigns set error=$3,updated_at=now() where organization_id=$1 and id=$2 and pausada_por_falta_de_whatsapp",
        [org, linha.id, MOTIVO_DA_ESPERA[resultado.motivo]],
      );
      esperando.push(linha.id);
    }
  }
  return { retomadas, esperando };
}
