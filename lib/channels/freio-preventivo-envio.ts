/**
 * A PORTA do freio preventivo — onde todo envio passa (`sendMessageHandler`).
 *
 * O circuito de saúde (`lib/agent-engine/health/circuit.ts`) decide e grava o
 * hold; esta é a metade que faltava: antes, o hold só retinha job do agente,
 * e abordagem (fila B2B), guia/oferta/boas-vindas (suporte proativo),
 * campanha, automação e token mandavam pelo número em risco sem ninguém
 * barrar. Agora a porta é uma só, para todos os canais com risco de ban.
 *
 * Regras, na ordem:
 *   1. Humano manual e conversa ativa (escreveu nas últimas 24h) sempre
 *      passam — pausar resposta não protege número nenhum.
 *   2. Hold preventivo ativo (ou block/response) pausa o PROATIVO com erro
 *      adiável (`FreioPreventivoError`, 429 + `libera_em`): a fila adia, não
 *      queima a tentativa nem marca falha.
 *   3. `risco_combinado` não pausa: desacelera (teto + espaçamento da
 *      retomada) enquanto o sinal mole durar.
 *   4. Depois que o hold sai, a retomada é gradual pela mesma régua — a
 *      fila represada não sai em rajada.
 *   5. Leitura do hold indisponível = proativo adiado (fail-closed); conversa
 *      ativa e humano nem leem o hold.
 *
 * `go_live` NÃO entra aqui de propósito: ele já retém o follow-up do agente
 * e a liberação inicial é ato do dono; barrar também a fila/suporte por
 * go-live pararia números que operam há semanas sem liberação formal —
 * decisão do dono, não deste freio. Quando um número em go-live mostra sinal
 * de risco, o circuito sobe o reason para o freio e aí esta porta barra.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { ehFreioPreventivo, HEALTH_DEFAULTS } from '@/lib/agent-engine/health/defaults';
import {
  decidirRetomada,
  ehEnvioProativo,
  retomadaGradualAte,
} from '@/lib/agent-engine/health/freio-preventivo';
import { ApiError } from '@/lib/api/types';
import { capabilitiesOf, DEFAULT_CHANNEL_PROVIDER } from '@/lib/channels/capabilities';
import type { ChannelProvider } from '@/lib/channels/types';
import { logger } from '@/lib/logger';

/** Erro adiável do freio: quem tem fila adia até `liberaEm`, sem queimar tentativa. */
export class FreioPreventivoError extends ApiError {
  constructor(
    readonly motivo: string,
    readonly liberaEm: Date,
    requestId: string,
  ) {
    super(
      429,
      'freio_preventivo_whatsapp',
      {
        motivo,
        libera_em: liberaEm.toISOString(),
        retry_after_seconds: Math.max(1, Math.ceil((liberaEm.getTime() - Date.now()) / 1000)),
      },
      requestId,
      'Envio proativo pausado pelo freio preventivo para proteger o número de bloqueio. ' +
        `Retomada prevista a partir de ${liberaEm.toISOString()}, gradual e espaçada. ` +
        'Responder quem escreveu continua funcionando.',
    );
    this.name = 'FreioPreventivoError';
  }
}

export function ehFreioPreventivoError(err: unknown): err is FreioPreventivoError {
  return err instanceof FreioPreventivoError;
}

interface LinhaDeSaude {
  health_hold_active: boolean;
  health_hold_reason: string | null;
  health_held_at: string | null;
  health_released_at: string | null;
}

function temRiscoDeBan(provider: string | null): boolean {
  try {
    return capabilitiesOf((provider ?? DEFAULT_CHANNEL_PROVIDER) as ChannelProvider).banRisk;
  } catch {
    return true; // provider fora da matriz: falha fechada, como no ritmo por token
  }
}

/**
 * Barra (lançando `FreioPreventivoError`) ou libera este envio. Chamado pelo
 * handler depois de ler a conversa e antes de qualquer linha nascer.
 */
export async function assertFreioPreventivo(
  supabase: SupabaseClient,
  entrada: {
    organizationId: string;
    channelSessionId: string;
    conversationId: string;
    provider: string | null;
    actorType: string;
    lastInboundAt: string | null;
    requestId: string;
    agora?: Date;
  },
): Promise<void> {
  const agora = entrada.agora ?? new Date();
  if (!temRiscoDeBan(entrada.provider)) return;
  const proativo = ehEnvioProativo({
    actorType: entrada.actorType,
    lastInboundAt: entrada.lastInboundAt ? new Date(entrada.lastInboundAt) : null,
    agora,
  });
  if (!proativo) return;

  const { data, error } = await supabase
    .from('channel_session_health')
    .select('health_hold_active, health_hold_reason, health_held_at, health_released_at')
    .eq('organization_id', entrada.organizationId)
    .eq('channel_session_id', entrada.channelSessionId)
    .maybeSingle();
  if (error) {
    // Fail-closed só no proativo: sem saber o estado do número, não dispara.
    logger.warn('[freio] leitura da saúde do número falhou — proativo adiado', {
      organization_id: entrada.organizationId,
      channel_session_id: entrada.channelSessionId,
      causa: error.message,
    });
    throw new FreioPreventivoError(
      'saude_indisponivel',
      new Date(agora.getTime() + 15 * 60_000),
      entrada.requestId,
    );
  }
  const saude = data as LinhaDeSaude | null;
  if (!saude) return; // sem linha = circuito ainda não avaliou; o tick cria em ≤5min

  const k = HEALTH_DEFAULTS;
  const reason = saude.health_hold_reason;

  if (saude.health_hold_active && ehFreioPreventivo(reason) && reason !== 'risco_combinado') {
    const heldAt = saude.health_held_at ? new Date(saude.health_held_at) : agora;
    throw new FreioPreventivoError(
      reason,
      new Date(heldAt.getTime() + k.cooldownMs),
      entrada.requestId,
    );
  }
  if (saude.health_hold_active && (reason === 'block_rate' || reason === 'response_rate')) {
    const heldAt = saude.health_held_at ? new Date(saude.health_held_at) : agora;
    throw new FreioPreventivoError(
      reason,
      new Date(heldAt.getTime() + k.cooldownMs),
      entrada.requestId,
    );
  }

  // Desaceleração (risco combinado ativo) ou retomada gradual pós-hold:
  // mesma régua de teto/espaçamento, ancorada no início do episódio.
  const desacelerando = saude.health_hold_active && reason === 'risco_combinado';
  const liberadoEm = saude.health_released_at ? new Date(saude.health_released_at) : null;
  const emRetomada =
    !saude.health_hold_active &&
    ehFreioPreventivo(reason) &&
    liberadoEm !== null &&
    agora.getTime() < retomadaGradualAte(liberadoEm, k).getTime();
  if (!desacelerando && !emRetomada) return;

  // Desacelerando: janela móvel de resumeWindowMs para trás (o sinal mole
  // pode durar mais que a janela; o teto é por janela, não para sempre).
  const desde = desacelerando
    ? new Date(agora.getTime() - k.resumeWindowMs)
    : (liberadoEm as Date);
  const retomadaAte = desacelerando
    ? new Date(agora.getTime() + k.resumeSpacingMs)
    : retomadaGradualAte(desde, k);

  // Conversas proativas novas desde o início do episódio: distintas, porque
  // sequência de bolhas na mesma conversa é um episódio só. A leitura é
  // limitada e conservadora (sent_via não-humano); erro aqui também fecha.
  const { data: recentes, error: erroRecentes } = await supabase
    .from('messages')
    .select('conversation_id, created_at')
    .eq('organization_id', entrada.organizationId)
    .eq('channel_session_id', entrada.channelSessionId)
    .eq('direction', 'outbound')
    .in('sent_via', ['ai', 'automation', 'system'])
    .gte('created_at', desde.toISOString())
    .order('created_at', { ascending: false })
    .limit(200);
  if (erroRecentes) {
    throw new FreioPreventivoError(
      'saude_indisponivel',
      new Date(agora.getTime() + 15 * 60_000),
      entrada.requestId,
    );
  }
  const linhas = (recentes ?? []) as Array<{ conversation_id: string; created_at: string }>;
  const conversas = new Map<string, Date>();
  for (const linha of linhas) {
    if (!conversas.has(linha.conversation_id)) {
      conversas.set(linha.conversation_id, new Date(linha.created_at));
    }
  }
  const ultimaDestaConversa = conversas.get(entrada.conversationId) ?? null;
  const mesmaConversaRecente =
    ultimaDestaConversa !== null && agora.getTime() - ultimaDestaConversa.getTime() < 10 * 60_000;
  const outras = [...conversas.entries()].filter(([id]) => id !== entrada.conversationId);
  const ultimaNovaEm = outras.length
    ? new Date(Math.max(...outras.map(([, quando]) => quando.getTime())))
    : null;

  const decisao = decidirRetomada({
    agora,
    retomadaAte,
    conversasNovasNaRetomada: outras.length,
    ultimaConversaNovaEm: ultimaNovaEm,
    mesmaConversaRecente,
    knobs: k,
  });
  if (!decisao.liberado) {
    throw new FreioPreventivoError(decisao.motivo, decisao.liberaEm, entrada.requestId);
  }
}
