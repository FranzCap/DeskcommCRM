/**
 * BUSCAR A SESSÃO PELO REF — a única porta por onde uma feature resolve uma
 * sessão de canal pelo identificador que o operador conhece.
 *
 * Mora em `lib/channels/` pelo mesmo motivo de `session-ref.ts`: o ref sai de
 * uma coluna DIFERENTE por provider (`waha_session_name`, `meta_phone_number_id`,
 * …), e quem escolher a coluna fora daqui vira o `if (provider === ...)` que o
 * invariante 1 da doutrina existe para proibir. O chamador passa o ref (ex.: o
 * valor guardado numa constante da feature); a coluna é detalhe daqui.
 *
 * A busca lê as linhas não arquivadas e casa o ref em JS com
 * `resolveSessionRef` — o PostgREST não expressa "a coluna do provider da
 * vez" numa única condição, e `channel_sessions` é tabela de configuração
 * (dezenas de linhas), não de volume.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  CHANNEL_SESSION_REF_COLUMNS,
  resolveSessionRef,
  type ChannelSessionRef,
} from "./session-ref";

export type SessaoDeCanal = {
  id: string;
  organization_id: string;
  status: string | null;
};

/** A sessão não arquivada cujo ref resolve para `ref`, ou `null`. */
export async function buscarSessaoPorRef(
  admin: SupabaseClient,
  ref: string,
): Promise<SessaoDeCanal | null> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select(`id, organization_id, status, ${CHANNEL_SESSION_REF_COLUMNS}`)
    .is("archived_at", null);
  if (error || !data) return null;
  const achada = (data as Array<Record<string, unknown>>).find(
    (linha) => resolveSessionRef(linha as unknown as ChannelSessionRef) === ref,
  );
  if (!achada) return null;
  return {
    id: achada["id"] as string,
    organization_id: achada["organization_id"] as string,
    status: (achada["status"] as string | null) ?? null,
  };
}
