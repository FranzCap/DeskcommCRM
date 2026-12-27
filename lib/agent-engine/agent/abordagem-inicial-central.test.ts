/**
 * Abordagem inicial da central de boas-vindas — as travas do turno que é a
 * primeira fala.
 *
 * O defeito: o `followup_turn` legado recebia o estado real no
 * `context_snapshot`, mas o bloco de abertura só entregava reason/promise.
 * Sem estado, o modelo mandou seis bolhas genéricas/repetidas e um link
 * errado. Aqui ficam pinçados: o estado ENTRA no bloco (Miguel: confirmar
 * e-mail/perfil/QR com o link certo; Breno: geração falhada/QR), o teto
 * físico de 1 só aperta o global, a pausa do canal consome sem enviar e sem
 * erro, e payload sem a marca da central não é consumido (suporte e os outros
 * agentes seguem como estavam).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  desempateBarraEsteTurno,
  deveConsumirPorPausaDeBoasVindas,
  ehAbordagemInicialCentral,
  linhasDoEstadoReal,
  mensagemFixaDaAbordagemInicial,
  tetoDeEnviosDoTurno,
  textoDoContextSnapshot,
} from './abordagem-inicial-central';
import { buildTemporalBlock, createFollowupTurnHandler } from './followup-turn';

const agora = new Date('2026-12-15T12:00:00Z');

describe('context_snapshot entra no bloco de abertura como estado real', () => {
  it('Miguel: confirmar e-mail, completar perfil e QR, com o link certo do estado', () => {
    const bloco = buildTemporalBlock({
      now: agora,
      reason: 'boas-vindas de cadastro novo',
      contextSnapshot:
        'Miguel cadastrou e ainda não confirmou o e-mail, não completou o perfil ' +
        'e não conectou o WhatsApp por QR. Link certo: https://exemplo.test/confirmar-email-miguel',
      lastInbound: null,
    });
    expect(bloco).toContain('Estado real registrado para este contato:');
    expect(bloco).toContain('não confirmou o e-mail');
    expect(bloco).toContain('não completou o perfil');
    expect(bloco).toContain('não conectou o WhatsApp por QR');
    expect(bloco).toContain('https://exemplo.test/confirmar-email-miguel');
    expect(bloco).toContain('use exatamente esse link');
    expect(bloco).toContain('NÃO invente link nenhum');
  });

  it('Breno: geração falhada e próximo passo QR, sem link no estado', () => {
    const bloco = buildTemporalBlock({
      now: agora,
      contextSnapshot: {
        contato: 'Breno',
        estado: 'a geração do site falhou',
        proximo_passo: 'conectar o WhatsApp por QR',
      },
      lastInbound: null,
    });
    expect(bloco).toContain('a geração do site falhou');
    expect(bloco).toContain('conectar o WhatsApp por QR');
    expect(bloco).toContain('Use SOMENTE esse estado');
  });

  it('sem snapshot, nenhum estado é inventado no bloco', () => {
    const bloco = buildTemporalBlock({ now: agora, lastInbound: null });
    expect(bloco).not.toContain('Estado real registrado');
    expect(textoDoContextSnapshot(null)).toBeNull();
    expect(textoDoContextSnapshot('  ')).toBeNull();
    expect(textoDoContextSnapshot({})).toBeNull();
    expect(linhasDoEstadoReal(undefined)).toEqual([]);
  });
});

describe('marca da abordagem inicial e pausa do canal', () => {
  it('central_92 ou boas_vindas_inicial, boolean ou texto, marcam o turno', () => {
    expect(ehAbordagemInicialCentral({ central_92: true })).toBe(true);
    expect(ehAbordagemInicialCentral({ boas_vindas_inicial: 'true' })).toBe(true);
    expect(ehAbordagemInicialCentral({ central_92: false })).toBe(false);
    expect(ehAbordagemInicialCentral({})).toBe(false);
  });

  it('pausa consome só a abordagem inicial que ia falar', () => {
    expect(deveConsumirPorPausaDeBoasVindas({ central_92: true }, 'true')).toBe(true);
    expect(
      deveConsumirPorPausaDeBoasVindas({ boas_vindas_inicial: true, purpose: 'send_message' }, true),
    ).toBe(true);
    // Sem pausa, não consome; sem marca da central, não consome (suporte e os
    // outros follow-ups seguem); classify não fala e não é consumido.
    expect(deveConsumirPorPausaDeBoasVindas({ central_92: true }, null)).toBe(false);
    expect(deveConsumirPorPausaDeBoasVindas({}, 'true')).toBe(false);
    expect(
      deveConsumirPorPausaDeBoasVindas({ central_92: true, purpose: 'classify' }, 'true'),
    ).toBe(false);
  });
});

describe('teto físico de 1 neste turno, sem mexer no global', () => {
  it('o teto do turno só aperta o knob da instalação', () => {
    expect(tetoDeEnviosDoTurno(3, 1)).toBe(1);
    expect(tetoDeEnviosDoTurno(3, undefined)).toBe(3);
    expect(tetoDeEnviosDoTurno(1, 3)).toBe(1);
    expect(tetoDeEnviosDoTurno(3, 0)).toBe(3);
    expect(tetoDeEnviosDoTurno(3, Number.NaN)).toBe(3);
  });

  it('o núcleo usa o teto do turno e tira schedule_followup das duas portas', () => {
    const fonte = readFileSync(join(__dirname, 'inbound-turn.ts'), 'utf8');
    expect(fonte).toContain(
      'tetoDeEnviosDoTurno(\n    deps.knobs.maxSendsPerTurn ?? DEFAULT_MAX_SENDS_PER_TURN,\n    input.maxSendsPerTurn,\n  )',
    );
    expect(fonte).toContain('!input.semAgendarFollowup && podeExporScheduleFollowup');
    expect(fonte).toContain('delete rawTools.crm_schedule_followup;');
    // O teto conta bolha: o fatiamento recebe o que RESTA do teto do turno
    // (teto SDR com piso de 4 para o Estado 2; teto explícito do chamador,
    // como o 1 da central, continua vencendo — ver maxSendsPerTurnSdr).
    expect(fonte).toContain('maxBubbles: Math.max(1, maxSendsPerTurnSdr - seq)');
    expect(fonte).toContain('contextoAngulo && input.maxSendsPerTurn === undefined');
  });
});

describe('handler: pausa consome sem enviar e sem erro', () => {
  const ORG = '3f1a9b7e-0000-4000-8000-000000000001';
  const CONTATO = '3f1a9b7e-0000-4000-8000-000000000002';
  const CONVERSA = '3f1a9b7e-0000-4000-8000-000000000003';
  const CANAL = '3f1a9b7e-0000-4000-8000-000000000004';

  function jobCom(payload: Record<string, unknown>) {
    return {
      id: '3f1a9b7e-0000-4000-8000-000000000005',
      organization_id: ORG,
      contact_id: CONTATO,
      kind: 'followup_turn',
      payload: {
        ...payload,
        service_boundary: {
          organization_id: ORG,
          contact_id: CONTATO,
          conversation_id: CONVERSA,
          service_revision: 1,
          demanda_id: null,
          demanda_revision: null,
        },
      },
    } as never;
  }

  function poolComPausa() {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('service_revision')) {
        return {
          rows: [
            {
              organization_id: ORG,
              contact_id: CONTATO,
              conversation_id: CONVERSA,
              service_revision: 1,
              demanda_id: null,
              demanda_revision: null,
              status: 'open',
              demanda_fechada_em: null,
            },
          ],
        };
      }
      return {
        rows: [
          {
            channel_session_id: CANAL,
            archived_at: null,
            canal_desativado: null,
            boas_vindas_pausada: 'true',
          },
        ],
      };
    });
    return { query };
  }

  it('abordagem inicial com boas_vindas_pausada resolve sem tocar modelo nem canal', async () => {
    const pool = poolComPausa();
    const info = vi.fn();
    const handler = createFollowupTurnHandler({ log: { info } } as never);
    await expect(
      handler(jobCom({ central_92: true, boas_vindas_inicial: true }), pool as never, {
        workerId: 'w1',
      }),
    ).resolves.toBeUndefined();
    // Só fronteira + canal foram lidos: nenhum envio, nenhum modelo, sem retry.
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('boas-vindas pausadas'),
      expect.objectContaining({ motivo: 'boas_vindas_pausada' }),
    );
  });

  it('payload sem a marca da central NÃO é consumido pela pausa', async () => {
    const pool = poolComPausa();
    const handler = createFollowupTurnHandler({ log: { info: vi.fn() } } as never);
    // Sem a marca, o turno segue para o núcleo (que aqui falha por deps
    // vazias) — o ponto é que ele não some em silêncio na pausa.
    await expect(handler(jobCom({}), pool as never, { workerId: 'w1' })).rejects.toThrow();
  });
});

describe('mensagem pronta da abordagem inicial sai sem modelo', () => {
  it('fixed_body da abordagem marcada é a bolha determinística', () => {
    expect(
      mensagemFixaDaAbordagemInicial({
        central_92: true,
        boas_vindas_inicial: true,
        fixed_body: '  Oi! Sua conta está criada. Painel: https://exemplo.test/login  ',
      }),
    ).toBe('Oi! Sua conta está criada. Painel: https://exemplo.test/login');
  });

  it('sem marca, sem texto ou classify: segue pelo agente, como sempre', () => {
    expect(mensagemFixaDaAbordagemInicial({ fixed_body: 'oi' })).toBeNull();
    expect(mensagemFixaDaAbordagemInicial({ central_92: true })).toBeNull();
    expect(mensagemFixaDaAbordagemInicial({ central_92: true, fixed_body: '  ' })).toBeNull();
    expect(
      mensagemFixaDaAbordagemInicial({
        central_92: true,
        purpose: 'classify',
        fixed_body: 'oi',
      }),
    ).toBeNull();
  });

  it('o handler legado envia a mensagem pronta pela cadeia de guardrails', () => {
    const fonte = readFileSync(join(__dirname, 'followup-turn.ts'), 'utf8');
    expect(fonte).toContain('const mensagemFixa = mensagemFixaDaAbordagemInicial(payload);');
    expect(fonte).toContain('abordagem inicial enviada sem modelo (mensagem pronta do payload)');
    // Texto de código para quem acabou de assinar não cai no gate de
    // repetição (terceira parecida na janela = veto mass_identical + 1 h).
    expect(fonte).toContain('{ semSpinning: true }');
    expect(fonte).toContain('enforceSpinning: false as const');
  });
});

describe('desempate do número compartilhado não barra a abordagem inicial', () => {
  it('abordagem inicial segue mesmo com a pessoa no banco da outra org', () => {
    expect(desempateBarraEsteTurno('numero_compartilhado_outra_org', true)).toBe(false);
  });
  it('inbound e outros turnos continuam barrados pelo desempate', () => {
    expect(desempateBarraEsteTurno('numero_compartilhado_outra_org', undefined)).toBe(true);
    expect(desempateBarraEsteTurno('numero_compartilhado_outra_org', false)).toBe(true);
  });
  it('outros motivos barram sempre, abordagem inicial ou não', () => {
    expect(desempateBarraEsteTurno('sem_autorizacao', true)).toBe(true);
    expect(desempateBarraEsteTurno('autorizacao_expirada', true)).toBe(true);
  });
});
