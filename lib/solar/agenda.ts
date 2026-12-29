/**
 * Regras de visita do robô solar + escolha do horário livre.
 *
 * As regras moram em `organizations.settings.solar.agenda_visitas` (jsonb).
 * Os compromissos em si continuam nas tabelas `calendar_*` existentes — a
 * grade é `/app/agenda`, reaproveitada. Aqui fica só a régua pura: dado o
 * relógio, as regras e os horários já ocupados, qual é o primeiro horário
 * livre em que o robô pode marcar visita sem perguntar.
 *
 * Fuso: a função trabalha no relógio de parede da empresa com um
 * deslocamento fixo em minutos (`deslocamento_fuso_minutos`, padrão -180 =
 * America/Sao_Paulo, que não tem horário de verão desde 2019). Quem chama
 * com outro fuso passa o deslocamento dele; a régua não adivinha.
 */
import { z } from "zod";

export interface RegrasDeVisita {
  /** Dias da semana em que o robô marca: 0 = domingo … 6 = sábado. */
  dias: number[];
  /** "HH:MM" — primeira visita pode começar aqui. */
  inicio: string;
  /** "HH:MM" — última visita tem de terminar até aqui. */
  fim: string;
  duracao_minutos: number;
  /** Folga de deslocamento antes e depois de cada visita, em minutos. */
  deslocamento_minutos: number;
  teto_por_dia: number;
  antecedencia_minima_horas: number;
}

export const REGRAS_PADRAO: RegrasDeVisita = {
  dias: [1, 2, 3, 4, 5, 6],
  inicio: "08:00",
  fim: "18:00",
  duracao_minutos: 60,
  deslocamento_minutos: 30,
  teto_por_dia: 4,
  antecedencia_minima_horas: 2,
};

const horaSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");

export const regrasDeVisitaSchema = z
  .object({
    dias: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    inicio: horaSchema,
    fim: horaSchema,
    duracao_minutos: z.number().int().min(15).max(480),
    deslocamento_minutos: z.number().int().min(0).max(240),
    teto_por_dia: z.number().int().min(1).max(20),
    antecedencia_minima_horas: z.number().min(0).max(168),
  })
  .strict()
  .refine((r) => minutosDoDia(r.fim) > minutosDoDia(r.inicio), {
    message: "O fim precisa ser depois do início.",
  });

function objeto(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Lê de `organizations.settings`; malformado ou ausente = padrão. Nunca lança. */
export function lerRegrasDeVisita(settings: unknown): RegrasDeVisita {
  const salvo = objeto(objeto(settings)?.solar)?.agenda_visitas;
  const parsed = regrasDeVisitaSchema.safeParse(salvo);
  if (!parsed.success) return { ...REGRAS_PADRAO, dias: [...REGRAS_PADRAO.dias] };
  return { ...parsed.data, dias: [...new Set(parsed.data.dias)].sort() };
}

export function minutosDoDia(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export interface IntervaloOcupado {
  inicio: string; // ISO
  fim: string; // ISO
}

export interface HorarioEscolhido {
  inicio: string; // ISO
  fim: string; // ISO
}

const MIN = 60_000;

/**
 * Primeiro horário livre respeitando dias, janela, duração, deslocamento,
 * teto do dia e antecedência mínima. `null` quando não há horário no
 * horizonte — aí o robô pergunta antes, em vez de inventar um horário.
 */
export function escolherHorarioLivre(args: {
  agora: Date;
  regras: RegrasDeVisita;
  ocupados: IntervaloOcupado[];
  deslocamento_fuso_minutos?: number;
  horizonte_dias?: number;
}): HorarioEscolhido | null {
  const { agora, regras } = args;
  const fuso = args.deslocamento_fuso_minutos ?? -180;
  const horizonte = args.horizonte_dias ?? 14;
  const ocupados = args.ocupados
    .map((o) => ({ inicio: Date.parse(o.inicio), fim: Date.parse(o.fim) }))
    .filter((o) => Number.isFinite(o.inicio) && Number.isFinite(o.fim) && o.fim > o.inicio)
    .sort((a, b) => a.inicio - b.inicio);

  const maisCedo = agora.getTime() + regras.antecedencia_minima_horas * 60 * MIN;
  const duracao = regras.duracao_minutos * MIN;
  const folga = regras.deslocamento_minutos * MIN;

  // Relógio de parede da empresa = UTC + deslocamento. Trabalhamos nesse
  // relógio deslocado e voltamos para UTC ao devolver.
  const parede = (utcMs: number) => utcMs + fuso * MIN;
  const deParede = (paredeMs: number) => paredeMs - fuso * MIN;

  const inicioDoDiaParede = (paredeMs: number) => {
    const d = new Date(paredeMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  };

  let dia = inicioDoDiaParede(parede(maisCedo));
  for (let i = 0; i <= horizonte; i++, dia += 24 * 60 * MIN) {
    const diaDaSemana = new Date(dia).getUTCDay();
    if (!regras.dias.includes(diaDaSemana)) continue;

    const janelaInicio = dia + minutosDoDia(regras.inicio) * MIN;
    const janelaFim = dia + minutosDoDia(regras.fim) * MIN;

    // Teto do dia: visitas já marcadas que começam neste dia de parede.
    const doDia = ocupados.filter((o) => {
      const p = parede(o.inicio);
      return p >= dia && p < dia + 24 * 60 * MIN;
    });
    if (doDia.length >= regras.teto_por_dia) continue;

    // Grade de 30 minutos a partir do início da janela.
    for (let candidato = janelaInicio; candidato + duracao <= janelaFim; candidato += 30 * MIN) {
      const inicioUtc = deParede(candidato);
      if (inicioUtc < maisCedo) continue;
      const fimUtc = inicioUtc + duracao;
      const bate = ocupados.some((o) => inicioUtc - folga < o.fim && fimUtc + folga > o.inicio);
      if (!bate) {
        return { inicio: new Date(inicioUtc).toISOString(), fim: new Date(fimUtc).toISOString() };
      }
    }
  }
  return null;
}
