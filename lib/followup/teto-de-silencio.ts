/**
 * O TETO DO SILÊNCIO — o prazo máximo em que um gatilho de silêncio ainda
 * alcança o contato.
 *
 * Uma constante só, lida pelo contrato do servidor (`api-schemas.ts`), pela
 * tela (`TriggerConfigControl.tsx`) e pelos modelos prontos (`modelos/`):
 * o teto vivia em duas cópias separadas do mesmo 10080 (7 dias) — uma no
 * schema, outra na tela — e nenhuma das duas dizia onde morava a decisão.
 *
 * Decisão do dono (10/dez/2026): o teto é PADRÃO para todos os tenants — todo
 * fluxo de follow-up NOVO já nasce com ele, e o máximo permitido é 30 dias.
 * Fluxo existente NÃO muda: nada aqui migra nem reescreve `trigger_config`
 * gravado; o padrão só entra quando o gatilho de silêncio é ESCOLHIDO (na
 * tela) ou INSTALADO (de modelo) pela primeira vez.
 */
 
/** Máximo permitido no campo "Silêncio máximo": 30 dias. */
export const MAX_SILENCIO_MINUTOS = 30 * 24 * 60;

/** O teto com que nasce todo gatilho de silêncio novo: 30 dias. */
export const DEFAULT_MAX_SILENCIO_MINUTOS = MAX_SILENCIO_MINUTOS;
