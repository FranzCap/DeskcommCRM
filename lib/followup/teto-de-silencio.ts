/**
 * Teto do silêncio do gatilho de silêncio: 30 dias (43.200 minutos).
 *
 * Um só número, três usos:
 * - o máximo que o schema aceita (`triggerConfigSchema`, `api-schemas.ts`);
 * - o default que a varredura usa quando o pointer não tem teto explícito
 *   (`silence-sweep.ts`) — sem ele, a reativação de um fluxo varria contatos
 *   calados há meses; com ele, só quem está calado há no máximo 30 dias;
 * - o máximo do input na tela do gatilho (`TriggerConfigControl.tsx`).
 *
 * 30 dias é guarda, não fim de sequência: o fim real continua sendo por
 * toques (máx. 3 inscrições por contato + pausa de reentrada). O valor
 * explícito no pointer sempre vence o default.
 */
export const MAX_SILENCIO_MINUTOS = 43_200;
