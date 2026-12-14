import { describe, expect, it, vi } from 'vitest';

import { buildFlowStepOpeningMessage } from './followup-turn';
import { TETO_DA_DESCRICAO, blocoDoNegocio, carregarBlocoDoNegocio, type NegocioDoFollowup } from './negocio-do-followup';

// O card medido numa instalação real, com nomes trocados por nada sensível:
// a descrição é o contexto inteiro, e o funil não tem campo personalizado.
const CARD_DA_OBRA: NegocioDoFollowup = {
  title: 'Edvan',
  description:
    'Fiz a visita na obra dele\nsão 2 casas\nO Carlão é o Construtor e preciso falar com ele sobre o INSS da obra',
  stage_name: 'IA Começar o atendimento',
  custom_fields: {},
  pipeline_settings: { fields: [] },
};

describe('blocoDoNegocio: o card do negócio chega ao turno de IA do fluxo', () => {
  it('leva a descrição e a etapa do card — o que faltava no caso medido', () => {
    const bloco = blocoDoNegocio(CARD_DA_OBRA);
    expect(bloco).toContain('## Negócio deste contato');
    expect(bloco).toContain('Etapa atual: IA Começar o atendimento');
    expect(bloco).toContain('são 2 casas');
    expect(bloco).toContain('INSS da obra');
  });

  it('leva os campos do NEGÓCIO declarados no funil, com o rótulo e o valor legível', () => {
    // Desde a #4669 todo campo que chega ao prompt é MARCADO "A IA pode ler":
    // os marcados aqui deixam fora só o que o teste quer deixar fora (escopo,
    // arquivo, vazio, chave não declarada), e não a marca.
    const bloco = blocoDoNegocio({
      ...CARD_DA_OBRA,
      custom_fields: { tipo: 'residencial', area_m2: 180, cpf_mestre: '000', visitado: true, planta: 'https://x/y.pdf', solto: 'z' },
      pipeline_settings: {
        fields: [
          { key: 'tipo', label: 'Tipo de obra', type: 'select', options: [{ value: 'residencial', label: 'Residencial' }], ia_pode_ler: true },
          { key: 'area_m2', label: 'Área (m²)', type: 'number', ia_pode_ler: true },
          { key: 'cpf_mestre', label: 'CPF', type: 'text', escopo: 'contato', ia_pode_ler: true },
          { key: 'visitado', label: 'Visita feita', type: 'boolean', ia_pode_ler: true },
          { key: 'planta', label: 'Planta', type: 'file', ia_pode_ler: true },
          { key: 'vazio', label: 'Prazo', type: 'text', ia_pode_ler: true },
        ],
      },
    });
    expect(bloco).toContain('Tipo de obra: Residencial');
    expect(bloco).toContain('Área (m²): 180');
    expect(bloco).toContain('Visita feita: Sim');
    // campo do CONTATO, arquivo, vazio e chave sem declaração ficam fora
    expect(bloco).not.toContain('CPF');
    expect(bloco).not.toContain('Planta');
    expect(bloco).not.toContain('Prazo');
    expect(bloco).not.toContain('solto');
  });

  it('só o campo marcado "A IA pode ler" entra no prompt (#4669)', () => {
    // Os dois campos estão preenchidos no card; só o marcado vai ao modelo.
    // Documento e observação interna são os exemplos da issue porque são
    // exatamente o que o dono do funil desmarca para não sair da empresa.
    const bloco = blocoDoNegocio({
      ...CARD_DA_OBRA,
      custom_fields: {
        documento: 'cnh-digital.pdf',
        observacao_interna: 'cliente com proposta de outro fornecedor',
      },
      pipeline_settings: {
        fields: [
          { key: 'documento', label: 'Documento', type: 'text', ia_pode_ler: true },
          { key: 'observacao_interna', label: 'Observação interna', type: 'text', ia_pode_ler: false },
        ],
      },
    });
    expect(bloco).toContain('Documento: cnh-digital.pdf');
    expect(bloco).not.toContain('Observação interna');
    expect(bloco).not.toContain('proposta de outro fornecedor');
  });

  it('campo antigo SEM a marca não vai ao modelo — ausência é desmarcado (#4669)', () => {
    // A decisão da fatia: `null` numa caixa de consentimento não é `sim`. Toda
    // definição que já existe (sem a chave) deixa de ir ao modelo até alguém
    // marcá-la — e o resto do card continua no bloco: o filtro tira o campo
    // não autorizado, não o contexto do negócio.
    const bloco = blocoDoNegocio({
      ...CARD_DA_OBRA,
      custom_fields: { condicao_de_saude: 'diabetes tipo 2' },
      pipeline_settings: {
        fields: [{ key: 'condicao_de_saude', label: 'Condição de saúde', type: 'text' }],
      },
    });
    expect(bloco).not.toContain('Condição de saúde');
    expect(bloco).not.toContain('diabetes tipo 2');
    expect(bloco).toContain('Etapa atual: IA Começar o atendimento');
    expect(bloco).toContain('INSS da obra');
  });

  it('leva o dado real do lead com rótulo fixo, sem definição no funil', () => {
    const bloco = blocoDoNegocio({
      title: 'Padaria Central',
      description: null,
      stage_name: null,
      custom_fields: {
        cidade: 'Curitiba',
        segmento: 'padaria',
        site_url: 'https://exemplo.site/padaria',
        tem_site: 'nao',
        site_atual_url: '',
        avaliacao: '4,8',
        qtd_avaliacoes: 132,
        comentarios_resumo: 'pão sempre fresquinho',
        endereco: 'Rua das Flores, 100',
        concorrente: 'Padaria do Bairro',
        concorrente_conferido: true,
        logo_real: 'nao',
        dados_reais: 'nota, avaliações, endereço',
        dados_genericos: 'logo, fotos',
        fonte_dados: 'caio',
        coletado_em: '2026-12-11',
      },
      pipeline_settings: { fields: [] },
    });
    expect(bloco).toContain('Cidade: Curitiba');
    expect(bloco).toContain('Segmento: padaria');
    expect(bloco).toContain('Link do site gerado: https://exemplo.site/padaria');
    expect(bloco).toContain('Já tem site: nao');
    expect(bloco).toContain('Avaliação: 4,8');
    expect(bloco).toContain('Quantidade de avaliações: 132');
    expect(bloco).toContain('Comentários de clientes (resumo): pão sempre fresquinho');
    expect(bloco).toContain('Endereço: Rua das Flores, 100');
    expect(bloco).toContain('Concorrente: Padaria do Bairro');
    expect(bloco).toContain('Logo real: nao');
    expect(bloco).toContain('Dados reais: nota, avaliações, endereço');
    expect(bloco).toContain('Dados genéricos: logo, fotos');
    expect(bloco).toContain('Fonte dos dados: caio');
    expect(bloco).toContain('Coletado em: 2026-12-11');
    // vazia não entra, nem o rótulo dela
    expect(bloco).not.toContain('Site atual');
    // a instrução curta acompanha o dado real
    expect(bloco).toContain('nunca invente dado');
    expect(bloco).toContain('Logo ou foto genérica nunca é a real');
    expect(bloco).toContain('O link do site quem manda é você');
  });

  it('dado real vazio, objeto e array ficam fora; chave fora da lista também', () => {
    const bloco = blocoDoNegocio({
      ...CARD_DA_OBRA,
      custom_fields: {
        cidade: '   ',
        avaliacao: { nota: 4.8 },
        comentarios_resumo: ['bom', 'ótimo'],
        concorrente: null,
        chave_solta: 'não entra',
      },
      pipeline_settings: { fields: [] },
    });
    expect(bloco).not.toContain('Cidade:');
    expect(bloco).not.toContain('Avaliação:');
    expect(bloco).not.toContain('Comentários de clientes');
    expect(bloco).not.toContain('Concorrente:');
    expect(bloco).not.toContain('não entra');
    // sem dado real, a instrução dele não custa token
    expect(bloco).not.toContain('Dado real do lead acima');
  });

  it('não duplica chave que o funil já declarou com ia_pode_ler', () => {
    const bloco = blocoDoNegocio({
      ...CARD_DA_OBRA,
      custom_fields: { cidade: 'Curitiba', avaliacao: '4,8' },
      pipeline_settings: {
        fields: [{ key: 'cidade', label: 'Cidade do negócio', type: 'text', ia_pode_ler: true }],
      },
    });
    expect(bloco).toContain('Cidade do negócio: Curitiba');
    expect(bloco).not.toContain('\nCidade: Curitiba');
    expect(bloco.match(/Curitiba/g)).toHaveLength(1);
    // a outra chave da lista continua entrando pelo rótulo fixo
    expect(bloco).toContain('Avaliação: 4,8');
  });

  it('não acrescenta nada quando não há negócio, ou o card só tem título', () => {
    expect(blocoDoNegocio(null)).toBe('');
    expect(
      blocoDoNegocio({ title: 'Edvan', description: '  ', stage_name: null, custom_fields: null, pipeline_settings: null }),
    ).toBe('');
  });

  it('corta a descrição no teto e diz que cortou', () => {
    const bloco = blocoDoNegocio({ ...CARD_DA_OBRA, description: 'a'.repeat(TETO_DA_DESCRICAO + 500) });
    expect(bloco).toContain('(descrição cortada)');
    expect(bloco).not.toContain('a'.repeat(TETO_DA_DESCRICAO + 1));
  });
});

describe('carregarBlocoDoNegocio: acréscimo que nunca derruba o turno', () => {
  it('filtra pela organização e pelo contato do job', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [CARD_DA_OBRA] });
    const bloco = await carregarBlocoDoNegocio({ query } as never, 'org-1', 'contato-1');
    expect(bloco).toContain('INSS da obra');
    expect(query.mock.calls[0]![0]).toMatch(/l\.organization_id = \$1 and l\.contact_id = \$2/);
    expect(query.mock.calls[0]![1]).toEqual(['org-1', 'contato-1']);
  });

  it('leitura que falha vira bloco vazio e aviso no log', async () => {
    const warn = vi.fn();
    const query = vi.fn().mockRejectedValue(new Error('conexão caiu'));
    expect(await carregarBlocoDoNegocio({ query } as never, 'org-1', 'contato-1', { warn })).toBe('');
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('buildFlowStepOpeningMessage: a abertura do passo de fluxo não inventa combinado', () => {
  const abrir = (negocio: string, hint?: string) =>
    buildFlowStepOpeningMessage('Agora são 17:43.', ['<ritual>'], negocio, hint);

  it('não diz ao modelo que ele "havia combinado retornar"', () => {
    const texto = abrir(blocoDoNegocio(CARD_DA_OBRA), 'Dê boas-vindas.');
    expect(texto).not.toMatch(/havia combinado retornar/);
    expect(texto).toMatch(/primeiro contato/);
  });

  it('põe o negócio antes da orientação do passo, que fica por último', () => {
    const texto = abrir(blocoDoNegocio(CARD_DA_OBRA), 'Dê boas-vindas.');
    const iNegocio = texto.indexOf('## Negócio deste contato');
    const iHint = texto.indexOf('## Orientação do passo do fluxo');
    expect(iNegocio).toBeGreaterThan(texto.indexOf('<ritual>'));
    expect(iHint).toBeGreaterThan(iNegocio);
    expect(texto.trimEnd().endsWith('Dê boas-vindas.')).toBe(true);
  });

  it('sem negócio e sem orientação, nenhum dos dois cabeçalhos aparece', () => {
    const texto = abrir('');
    expect(texto).not.toContain('## Negócio deste contato');
    expect(texto).not.toContain('## Orientação do passo do fluxo');
  });
});
