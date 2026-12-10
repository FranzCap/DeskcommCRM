/**
 * Bolhas da resposta (#82, 10/dez/2026).
 *
 * Bolhas de UMA resposta são UM envio só: a pausa entre elas é humana (1,2–3 s),
 * nunca o throttle anti-ban do número (3–7 min por bolha — medido na Unit:
 * +193 s e +196 s, turno de 7 min segurando o lock do número).
 */
import { describe, expect, it, vi } from 'vitest';

import { pausaEntreBolhas, sendInBubbles } from './split-message';

describe('pausaEntreBolhas', () => {
  it('sem config (NULL, o comum): 1,2 s + variação — nunca minutos', () => {
    expect(pausaEntreBolhas(null, () => 0)).toBe(1200);
    expect(pausaEntreBolhas(null, () => 0.999)).toBe(1999);
    expect(pausaEntreBolhas(undefined, () => 0.5)).toBe(1600);
  });

  it('configurado dentro da faixa: vale a config', () => {
    expect(pausaEntreBolhas(2000, () => 0)).toBe(2000);
    expect(pausaEntreBolhas(2000, () => 0.5)).toBe(2400);
  });

  it('configurado alto (ex.: 60 s de pausa entre respostas): travado em 2,2 s — nenhuma config recria o gap de minutos', () => {
    expect(pausaEntreBolhas(60_000, () => 0)).toBe(2200);
    expect(pausaEntreBolhas(60_000, () => 0.999)).toBe(2999);
  });

  it('configurado 0 ou negativo: cai no piso de 1,2 s — bolha sem pausa leria como rajada de robô', () => {
    expect(pausaEntreBolhas(0, () => 0)).toBe(1200);
    expect(pausaEntreBolhas(-500, () => 0)).toBe(1200);
  });

  it('NaN: cai no default de 1,2 s', () => {
    expect(pausaEntreBolhas(Number.NaN, () => 0)).toBe(1200);
  });
});

describe('sendInBubbles dorme a pausa entre bolhas, não o throttle', () => {
  it('3 bolhas: 2 pausas com o valor do jitter, na ordem, sem pausa antes da 1ª', async () => {
    const sonos: number[] = [];
    const enviados: string[] = [];
    const resultado = await sendInBubbles('Primeira ideia.\n\nSegunda ideia.\n\nTerceira ideia.', {
      enabled: true,
      maxChars: 600,
      sleep: async (ms) => {
        sonos.push(ms);
      },
      jitter: () => 1500,
      send: async (bolha) => {
        enviados.push(bolha);
        return { kind: 'sent', messageId: `m-${enviados.length}` };
      },
    });

    expect(resultado.kind).toBe('sent');
    expect(enviados).toEqual(['Primeira ideia.', 'Segunda ideia.', 'Terceira ideia.']);
    // 2 intervalos (entre a 1ª–2ª e a 2ª–3ª), cada um com a pausa humana —
    // e nada antes da 1ª bolha.
    expect(sonos).toEqual([1500, 1500]);
  });

  it('veto na 2ª bolha: para aqui — a 3ª não sai', async () => {
    const enviados: string[] = [];
    const send = vi.fn(async (bolha: string) => {
      enviados.push(bolha);
      return enviados.length === 2
        ? { kind: 'vetoed', messageId: null }
        : { kind: 'sent', messageId: `m-${enviados.length}` };
    });
    const resultado = await sendInBubbles('Um.\n\nDois.\n\nTrês.', {
      enabled: true,
      maxChars: 600,
      sleep: async () => {},
      jitter: () => 1200,
      send,
    });

    expect(resultado.kind).toBe('vetoed');
    expect(enviados).toEqual(['Um.', 'Dois.']);
  });
});
