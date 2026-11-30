# Plano Estratégico de Desbloqueio e Estabilização do CI — Repositório Oficial

**Repositório**: `MaxtecInovacoes/DeskcommCRM`  
**Data**: 29 de Novembro de 2026  
**Status**: Documento de Planejamento e Governança Técnica (Sem alterações de código de produto)

---

## 1. Desbloqueio do GitHub Actions no Repositório Oficial

### 1.1. Diagnóstico do Bloqueio de Billing
No commit `7019c472e45c82d61f39fb5bd79cba1dc5aa0f9c`, os workflows de CI não iniciaram nos runners do GitHub (`ubuntu-latest`), gerando a anotação:

> *"The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings"*

### 1.2. Por que Repositórios Privados Consomem Minutos
- **Repositórios públicos**: O GitHub oferece minutos ilimitados gratuitos de GitHub Actions para runners padrão Linux.
- **Repositórios privados**: Contam com uma franquia mensal limitada (2.000 minutos/mês para contas Free da organização; 3.000 minutos/mês para planos Team).
- **Spending Limit padrão**: Em organizações novas, o *Spending Limit* (limite de gastos adicionais) vem travado por padrão em `$0`. Quando a franquia de minutos gratuitos do mês é consumida, o GitHub recusa imediatamente o agendamento de qualquer novo job.

### 1.3. Caminho na UI do GitHub para Ajuste do Spending Limit
Para permitir que o GitHub volte a agendar jobs em runners públicos:
1. Acessar a organização como proprietário (*Owner*): `https://github.com/organizations/MaxtecInovacoes/settings/billing`.
2. No menu lateral esquerdo, clicar em **Billing and plans** (ou **Plans and usage**).
3. Rolar até a seção **Spending limits**.
4. Ao lado de **Actions**, clicar em **Edit**.
5. Definir um limite controlado (ex.: `$5` ou `$10` dólares) para evitar gastos descontrolados, ou atualizar a forma de pagamento se houver pendência de cobrança ativa.
6. Salvar as alterações.

### 1.4. Alternativa Soberana: Self-Hosted Runner (Executor Próprio na VPS)
Para não depender de compra contínua de minutos em runners públicos:
- O DeskcommCRM pode registrar um runner auto-hospedado (*Self-hosted Runner*) na VPS da Maxtec.
- **Vantagens**:
  1. **Consumo zero de minutos**: Não debita minutos nem gera custo de Actions na conta do GitHub.
  2. **Performance muito superior**: A VPS possui CPUs e memória superiores às 2 vCPUs / 7 GB dos runners públicos, reduzindo drasticamente os tempos de compilação e testes.
  3. **Zero filas**: Execução imediata sem aguardar disponibilidade na nuvem do GitHub.
- **Como configurar**:
  1. Na organização ou repositório: `Settings → Actions → Runners → New runner`.
  2. Instalar o serviço do runner na VPS sob usuário dedicado (ex.: `/opt/actions-runner`).
  3. Nos workflows, os jobs podem declarar `runs-on: [self-hosted, linux]`.

### 1.5. Riscos de Subir Limite sem Controlar Concorrência
- Uma única execução completa do PR dispara simultaneamente dezenas de jobs:
  - `ci.yml`: 13 jobs (9 shards de `verify-parte`, `invariants-alcance`, `invariants-majors`, etc.).
  - `e2e.yml`: 8 shards de testes de navegação Playwright.
  - `perf.yml`: Build de produção e análise de bundles.
  - `publish-image.yml`: Compilação de container Docker.
- Se cada push concorrente queimar 300 a 500 minutos de máquina pública, um limite aberto sem teto pode gerar cobranças inesperadas.
- **Recomendação**: Manter spending limit com teto estrito (ex.: `$10`) e garantir o cancelamento de execuções obsoletas (`concurrency: cancel-in-progress`).

---

## 2. Bootstrapping Canônico de Release

### 2.1. O Problema da Ausência de Release no Repositório Novo
No repositório novo `MaxtecInovacoes/DeskcommCRM`, não existem tags históricas nem releases publicadas. O step de isolamento `test:db:update` (executado em `invariants-majors`) consulta a última release oficial para testar se o script de atualização de banco (`update.sh`) roda limpo sobre uma base prévia.

### 2.2. Por que NÃO Criar Tag Manual Local
- Criar tags manuais com `git tag v1.128.0` e dar push avulso:
  1. Bypassa o fluxo oficial de conformidade de releases.
  2. Não consome nem valida os fragmentos acumulados em `.release/fragmentos/`.
  3. Quebra a rastreabilidade do SemVer e das notas de lançamento automáticas.
  4. Pode gerar divergência criptográfica de commit com o histórico do repositório upstream.

### 2.3. Por que NÃO Usar `CONFERENCIA_KIT_RELEASE` Permanente no CI
- Fixar `CONFERENCIA_KIT_RELEASE: v1.128.0` via variável de ambiente no workflow foi um workaround temporário descartado:
  1. Congela o CI em uma versão histórica estática, perdendo a capacidade de detectar quebras reais de migração nas versões futuras (v1.129.0, v1.130.0).
  2. Mascara a saúde real do repositório.

### 2.4. Fluxo Canônico de Bootstrapping
1. Concluir a aprovação do PR #1 com os gates verificados.
2. Realizar o merge seguro na branch `main` do repositório oficial.
3. Acionar o workflow canônico `release.yml` sobre a `main`.
4. O `release.yml` executará `pnpm release:cortar`, consolidando os 24 fragmentos pendentes, elevando o SemVer para `v1.129.0` e publicando a primeira release oficial e tag criptográfica soberana da Maxtec.
5. A partir desse momento, todas as execuções subsequentes de `invariants-majors` terão a linhagem canônica presente no próprio repositório oficial.

---

## 3. Plano de Shards do `verify-parte`

### 3.1. Diagnóstico do Gargalo Atual
- Atualmente, `verify-parte` divide a suíte em 9 partes:
  - Partes 1 a 7: executam `pnpm vitest run --shard=${{ matrix.parte }}/7` da suíte unitária de produto.
  - Partes 8 e 9: executam cercas arquiteturais e fatias do kit.
- Em runners públicos de 2 vCPUs, as partes mais densas (especialmente partes 6 e 7) levam entre 13 e 15.5 minutos. Como o teto estrito de travamento é 15 minutos (`TETOS["ci.yml::verify-parte"]`), qualquer variação de latência no runner público leva o job a ser cancelado por relógio.

### 3.2. Estratégia de Repartição sem Subir Orçamento
- **Regra de ouro**: O teto de 15 minutos e o orçamento de 12 minutos **NÃO DEVEM SER AUMENTADOS**. Subir o relógio apenas mascara o inchaço da suíte.
- **Solução**: Repartir a suíte de produto em mais fatias.
  - Exemplo: expandir a matrix para 11 partes (`parte: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]`).
  - Alocar partes 1 a 9 para testes unitários (`--shard=${{ matrix.parte }}/9`).
  - Alocar partes 10 e 11 para cercas arquiteturais e isolamento do kit.
  - Com 9 shards unitários, a carga média por runner cai de ~14 min para ~7.5 a 8 min, operando com ampla margem de segurança dentro do orçamento de 12 min.

### 3.3. Cuidados Mandatórios com `tests/unit/preambulo-do-ci-nao-come-o-relogio.test.ts`
O arquivo `tests/unit/preambulo-do-ci-nao-come-o-relogio.test.ts` possui guardas estritas que inspecionam o texto do `ci.yml`:
1. `parte: [1..N]`: A lista de partes na matrix deve ser contígua, começando em 1 e sem saltos.
2. Partes com unit tests: As partes que executam unit devem ser estritamente `1..comUnit.length`.
3. `--shard=${{ matrix.parte }}/N`: O divisor `N` no comando Vitest deve bater rigorosamente com o número total de partes que rodam unit.
4. Exclusão no `if:`: O step `Unit tests` deve excluir explicitamente as partes de cercas/kit usando apenas a sintaxe `matrix.parte != X && matrix.parte != Y`.
5. Validação de Tetos: Qualquer job adicionado ou modificado deve ter seu teto validado contra o mapa `TETOS`.

> **Nota**: Nenhuma alteração no `ci.yml` ou em `preambulo-do-ci-nao-come-o-relogio.test.ts` será realizada neste momento. A mudança técnica está planejada para ser aplicada após o desbloqueio do CI.

---

## 4. Plano de Otimização e Estabilidade do E2E

### 4.1. Diagnóstico de Concorrência e Quedas nos Shards E2E
No workflow `e2e.yml`:
- Os testes end-to-end são divididos em 8 shards concorrentes.
- Cada shard executa de forma independente:
  1. Subida dos containers do banco de teste.
  2. Compilação completa do Next.js via `pnpm build`.
  3. Execução dos testes Playwright contra a aplicação em pé.
- Em runners públicos compartilhados, 8 compilações simultâneas do Next.js competem por recursos e memória. Picos de uso de RAM acima de 7 GB disparam o OOM Killer do Linux (`SIGKILL`), resultando em terminação abrupta com código de saída nulo ou cancelamento de jobs.

### 4.2. Estratégia de Arquitetura: Build Once, Test Many
Em vez de 8 compilações paralelas do Next.js:
1. **Job Centralizador de Build (`build-app`)**:
   - Um único job compila o frontend e o servidor Next.js (`pnpm build`).
   - Salva a pasta `.next/` e artefatos de build como cache ou artefato de workflow (`actions/upload-artifact`).
2. **Execução Leve nos Shards**:
   - Os 8 shards de teste apenas baixam o artefato pré-compilado (`actions/download-artifact`).
   - Iniciam o servidor de teste diretamente via `next start` sem compilar nada.
   - Executam os testes de ponta a ponta Playwright com consumo mínimo de CPU e RAM.
- **Benefícios**:
  - Economia de até 70% nos minutos consumidos por execução.
  - Eliminação total dos erros de OOM durante o build nos runners dos shards.

### 4.3. Critérios de Medição Antes de Alterar a Matrix
Antes de modificar a estrutura do `e2e.yml`:
1. Inspecionar os relatórios de execução anteriores para quantificar se a terminação ocorreu durante o step de `Build Next.js` ou na execução dos testes do Playwright.
2. Validar o log do sistema (`dmesg` / syslog) para confirmar ocorrências de `Out of memory: Kill process`.
3. Testar a viabilidade do cache do build localmente para certificar que o servidor Next.js sobe adequadamente a partir de artefatos descompactados.

---

## 5. Próximos Passos Recomendados

1. **Ação Externa na Conta GitHub**: Proprietário da organização `MaxtecInovacoes` ajusta o Spending Limit para desbloquear o início dos runners.
2. **Re-disparo dos Workflows do PR #1**: Com o billing liberado, re-executar os jobs do PR no commit `7019c472e`.
3. **Aplicação do Sharding de `verify-parte`**: Se os runners públicos apresentarem flutuação de tempo nas partes 6 e 7, aplicar a redistribuição para 11 partes com atualização atômica do teste de preâmbulo.
4. **Merge do PR #1 na `main`**: Com todos os checks verdes e aprovados.
5. **Corte da Release Inicial `v1.129.0`**: Execução do `release.yml` para estabelecer a linhagem soberana do repositório.
