/**
 * KPI do painel solar — a conta pura por trás de `/app/solar`.
 *
 * Os números vêm das MESMAS tabelas do kanban (`crm_leads`, `crm_stages`,
 * `crm_proposals`, `conversations`, `solar_financiamentos`): a rota
 * `GET /api/v1/solar/painel` conta no banco e esta função decide o que a
 * tela mostra, incluindo o próximo passo quando ainda não há nada. Sem
 * dado inventado: zero é zero, e o próximo passo diz o que fazer.
 */

export interface ContagensDoPainel {
  leads_hoje: number;
  em_conversa: number;
  propostas_apresentadas: number;
  financiamentos_aprovados: number;
  valor_em_negociacao_cents: number;
  total_de_leads: number;
  whatsapp_conectado: boolean;
  decisoes_pendentes: number;
}

export type ProximoPasso =
  | { tipo: "conectar_whatsapp"; texto: string; href: string }
  | { tipo: "trazer_leads"; texto: string; href: string }
  | { tipo: "decidir"; texto: string; href: string }
  | { tipo: "trabalhar_fila"; texto: string; href: string };

export interface PainelSolar extends ContagensDoPainel {
  proximo_passo: ProximoPasso;
}

export function montarPainel(contagens: ContagensDoPainel): PainelSolar {
  let proximo_passo: ProximoPasso;
  if (!contagens.whatsapp_conectado) {
    proximo_passo = {
      tipo: "conectar_whatsapp",
      texto: "Conecte o WhatsApp da empresa. Sem ele, o robô não atende ninguém.",
      href: "/app/connections",
    };
  } else if (contagens.total_de_leads === 0) {
    proximo_passo = {
      tipo: "trazer_leads",
      texto:
        "Ainda não chegou nenhum lead. Lead vem do anúncio ligado ao WhatsApp, de lista que você subir ou de cadastro manual no funil.",
      href: "/app/kanban",
    };
  } else if (contagens.decisoes_pendentes > 0) {
    proximo_passo = {
      tipo: "decidir",
      texto:
        contagens.decisoes_pendentes === 1
          ? "Tem 1 decisão esperando você. O robô só continua depois do seu sim ou não."
          : `Tem ${contagens.decisoes_pendentes} decisões esperando você. O robô só continua depois do seu sim ou não.`,
      href: "/app/solar/decisoes",
    };
  } else {
    proximo_passo = {
      tipo: "trabalhar_fila",
      texto: "Tudo andando. Acompanhe as conversas e o funil.",
      href: "/app/kanban",
    };
  }
  return { ...contagens, proximo_passo };
}

/**
 * Valor em negociação = soma dos leads ABERTOS (o mesmo recorte do kanban:
 * `status = 'open'`). Lead ganho ou perdido não entra.
 */
export function somarValorEmNegociacao(
  leads: readonly { status: string; value_cents: number | null }[],
): number {
  let total = 0;
  for (const lead of leads) {
    if (lead.status === "open" && typeof lead.value_cents === "number") total += lead.value_cents;
  }
  return total;
}

/** Início do dia de hoje no fuso da empresa, em ISO UTC. */
export function inicioDoDiaNoFuso(agora: Date, timeZone: string): string {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(agora);
  const p: Record<string, number> = {};
  for (const parte of partes) {
    if (parte.type !== "literal") p[parte.type] = Number(parte.value);
  }
  // O relógio de parede "agora" lido como se fosse UTC, menos o instante
  // real, é o deslocamento do fuso neste momento.
  const paredeComoUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  const deslocamento = paredeComoUtc - Math.floor(agora.getTime() / 1000) * 1000;
  const inicioParede = Date.UTC(p.year!, p.month! - 1, p.day!);
  return new Date(inicioParede - deslocamento).toISOString();
}
