# PRD — Fila B2B unificada de prospecção DeskcommCRM (2026-11-28)

## 1. Objetivo

Criar uma fila única e idempotente de prospecção B2B, centralizada no banco atual do DeskcommCRM, que una:

1. sites publicados pela FraLib, com prioridade máxima, para Franz SDR vender o site pronto;
2. leads minerados pelo Hunter B2B/SuperAdmin, exclusivamente para o Tenant 2;
3. itens vindos do fluxo SuperAdmin, exclusivamente para o Tenant 2, se a regra confirmar que ainda não foram contatados.

A fila deve ser consumida pelo cron oficial `/api/v1/cron/prospecting`, sem segundo agendador, worker paralelo ou trigger Postgres fazendo HTTP.

## 2. Decisões aprovadas

- Não criar outro banco de dados.
- A fila pertence ao banco atual do DeskcommCRM.
- FraLib continua sendo fonte de leads/sites.
- DeskcommCRM é dono da fila, da cadência, das mensagens e da auditoria.
- Tenant 2 possui fila completa: `site_gerado` + `hunter_b2b`.
- Demais tenants possuem fila simples: somente `site_gerado`.
- Site gerado tem prioridade sobre Hunter B2B e SuperAdmin.
- Base legal por legítimo interesse derivado da origem, sem consentimento prévio obrigatório.
- A base legal nasce junto com o item da fila, com referência rastreável.
- Opt-out revoga a base legal e encerra a sequência.
- Consumo exclusivo pelo cron oficial de prospecção.
- Publicação deve usar repositório/CI da Maxtec, nunca `melgarafael/DeskcommCRM`.
- Nenhuma execução em produção antes de autorização explícita.

## 3. Volume medido em 2026-11-28

### Tenant 2 — sites

- leads: 309
- com site: 97
- sites publicados/prontos: 56
- já avançados: 49
- pendentes de abordagem: 7

### Tenant 2 — Hunter B2B / SuperAdmin

- total: 500
- ativo/novo: 240
- ativo/outreach_enviado: 104
- ativo/sem_whatsapp: 85
- ativo/em_disparo: 32
- ativo/erro_envio: 30
- ativo/pendente_wpp: 4
- optout: 3
- sem_whatsapp: 1
- ativo/hook: 1

### Fila atual

- campanha canária: paused
- candidatos sent: 1
- fila pendente real: 0

Volume inicial potencial: 7 sites + 240 hunter + 4 superadmin pendentes, sujeito a confirmação e deduplicação.

## 4. Arquitetura

```text
FraLib DB (fonte)
  leads.site_url/url_site
  superadmin_leads.hunter_b2b
        │
        │ produtor/ingestão autenticada
        ▼
DeskcommCRM DB (dono da fila)
  prospecting_queue_items
  prospecting_legal_bases
  prospecting_send_batches
  prospecting_queue_events
        │
        ▼
/api/v1/cron/prospecting
        │
        ▼
WAHA → WhatsApp
```

## 5. Schema proposto

### 5.1. `prospecting_queue_items`

Campos mínimos:

- `id uuid primary key`
- `organization_id uuid not null`
- `tenant_id integer not null`
- `lead_id text not null`
- `origin text not null check (origin in ('site_gerado','hunter_b2b'))`
- `priority integer not null`
- `status text not null`
- `campaign_id uuid null`
- `channel_session_id text null`
- `agent_id text null`
- `contact_id text null`
- `conversation_id text null`
- `site_url text null`
- `legal_basis_id uuid not null references prospecting_legal_bases(id)`
- `idempotency_key text not null unique`
- `attempts integer not null default 0`
- `last_error text null`
- `reserved_at timestamptz null`
- `sent_at timestamptz null`
- `created_at timestamptz not null default now()`
- `updated_at timestamptz not null default now()`

Estados:

`pending`, `reserved`, `sending`, `sent`, `failed`, `replied`, `optout`, `cancelled`, `blocked_lgpd`.

### 5.2. `prospecting_legal_bases`

- `id uuid primary key`
- `organization_id uuid not null`
- `tenant_id integer not null`
- `lead_id text not null`
- `origin text not null`
- `type text not null default 'legitimo_interesse'`
- `reference text not null`
- `registered_at timestamptz not null default now()`
- `revoked_at timestamptz null`
- `revocation_reason text null`
- unique por `tenant_id + lead_id + origin`

### 5.3. `prospecting_send_batches`

- `id uuid primary key`
- `organization_id uuid not null`
- `channel_session_id text not null`
- `status text not null`
- `batch_number integer not null`
- `next_send_at timestamptz null`
- `pause_until timestamptz null`
- `created_at timestamptz not null default now()`

### 5.4. `prospecting_queue_events`

- `id uuid primary key`
- `queue_item_id uuid not null`
- `event_type text not null`
- `request_id text null`
- `payload jsonb not null default '{}'`
- `created_at timestamptz not null default now()`

Eventos mínimos: `created`, `legal_basis_registered`, `reserved`, `sent`, `failed`, `blocked_lgpd`, `optout`, `revoked`, `cancelled`.

## 6. Regras de ingestão

### 6.1. Site gerado

Critério:

- `leads.status = concluido`
- `site_url` ou `url_site` preenchido
- `sdr_stage IS NULL` ou `sdr_stage = pendente_wpp`
- tenant correspondente
- sem opt-out
- sem item duplicado

Prioridade: 10.

Agente: Franz SDR, mensagem de venda do site pronto.

### 6.2. Hunter B2B

Critério:

- `superadmin_leads.user_id = 2`
- `origem = hunter_b2b`
- `status = ativo`
- `sdr_stage = novo`
- sem opt-out
- sem duplicidade

Prioridade: 5.

### 6.3. SuperAdmin pendente

Critério:

- `user_id = 2`
- `status = ativo`
- `sdr_stage = pendente_wpp`

Prioridade: 4.

Regra pendente: se `pendente_wpp` significar aguardando resposta do lead, não entrar na fila de disparo ativo.

### 6.4. Exclusões

- `sem_whatsapp`
- `optout`
- `hook`
- leads já contactados
- `erro_envio` fora de fila de retry separada
- itens duplicados

## 7. Cadência anti-ban

- primeiro lote: 3 mensagens;
- intervalo entre mensagens: sorteio uniforme entre 180 e 240 segundos, incluindo segundos;
- pausa após lote: sorteio uniforme entre 600 e 900 segundos;
- segundo lote: sorteio entre 2 e 3 mensagens;
- alternância real de minutos/segundos;
- janela: 08:00–19:00, `America/Sao_Paulo`;
- segunda a sábado;
- domingo suspenso;
- opt-out ou resposta inbound encerra sequência;
- respeitar `channel_knobs` existente;
- nunca agendar para fora da janela;
- persistir `next_send_at` para auditoria.
- pausa entre lotes VALE (rewire, 03/dez/2026): o lote `completed` com `pause_until` no futuro é lido e respeitado — antes, só o lote `active` era lido e a pausa não era aplicada (o envio seguinte saía 59 s depois do anterior).
- teto diário (rewire, 03/dez/2026): o `daily_limit` da campanha (`config`, padrão 10) é respeitado; atingido, o item volta para `pending` e tenta no dia seguinte — o teto não falha o item.

## 8. Idempotência e concorrência

- chave única por tenant + origem + lead + finalidade;
- reserva atômica para evitar dois workers/cron pegarem o mesmo item;
- `sending` deve expirar para `failed` ou retry controlado sem reenviar mensagem já aceita;
- `external_id` WAHA deve ser registrado;
- se já houver mensagem outbound para o contato/campanha, não criar nova abordagem;
- um único cron processa a fila;
- ordenação: prioridade DESC, created_at ASC.

## 9. LGPD

- base legal: legítimo interesse derivado da origem;
- sem exigir consentimento prévio;
- registrar `prospecting_legal_bases` na mesma transação do item;
- opt-out revoga base legal;
- revogação interrompe a sequência;
- logs não podem conter telefone completo, token, prompt integral ou conteúdo integral da mensagem.

## 10. Observabilidade

Logs estruturados por etapa:

- `request_id`
- `queue_item_id`
- `tenant_id`
- `organization_id`
- `origin`
- `etapa`
- `duracao_ms`
- `status`
- `external_id` quando disponível

Métricas:

- pendentes por origem/prioridade;
- enviados;
- failed;
- blocked_lgpd;
- optout;
- tempo de fila;
- latência por etapa até WAHA.

## 11. Testes obrigatórios

1. site publicado cria item prioritário;
2. hunter novo cria item;
3. tenant diferente de 2 não aceita hunter/superadmin;
4. duplicidade não cria segundo item;
5. LGPD ausente bloqueia;
6. optout revoga e encerra;
7. prioridade site_gerado > hunter > superadmin;
8. lote de 3 + pausa 10–15 min + lote 2–3;
9. jitter em segundos;
10. janela/domingo;
11. reserva atômica;
12. retry não duplica mensagem;
13. cron não cria segundo agendador;
14. logs sem PII;
15. teste de sabotagem: remover uma etapa crítica e provar que o teste falha.

## 12. Migração e rollout

- criar migration versionada no `supabase/migrations/`;
- cabeçalho `-- manifest: <o que e por que>`;
- apêndice idempotente no `supabase/baseline.sql`;
- testar install/update em Postgres descartável;
- ingestão inicial por rotina versionada e idempotente;
- rollout por tenant, começando Tenant 2;
- manter campanha paused até validação final;
- canário somente com número autorizado expressamente;
- rollback: desativar produtor/campanha pela UI, preservar dados e auditoria.

## 13. Proibições

- Não criar outro banco.
- Não criar segundo cron.
- Não criar trigger HTTP.
- Não usar SQL ad-hoc na VPS.
- Não aplicar patch manual na VPS.
- Não buildar imagem na VPS.
- Não publicar em `melgarafael/DeskcommCRM`.
- Não criar tag manual.
- Não fazer deploy sem release.
- Não disparar canário sem autorização expressa.

## 14. Critério de pronto

- PRD técnico revisado;
- migrations/testes criados;
- ingestão e cron implementados localmente;
- typecheck/lint/build/testes com exit code;
- documento de auditoria atualizado;
- repositório/CI da Maxtec definido;
- release publicada pelo CI;
- VPS atualizada por imagem publicada;

## 15. Rewire do disparo — a mensagem é escrita pelo agente (03/dez/2026)

Decisão do dono (02/dez/2026 19:03, início autorizado 03/dez/2026 12:56). Antes, a fila mandava sozinha um texto fixo sem chamar o agente, e o agente só entrava quando alguém respondia. A fila continua dona de tempo/ordem/ritmo; quem escreve a mensagem é o agente, na hora, com os dados da empresa.

- Na hora do envio, a fila chama o agente da origem e ele escreve a mensagem com o `system_prompt` da versão PUBLICADA (chamada única de modelo, sem tools, teto de 300 tokens de saída). Nunca texto fixo, nunca duas mensagens iguais.
- Modelo fora do ar (ou agente sem versão publicada, ou texto vazio): nada é enviado — o item volta para `pending` e tenta em 15 min. Não existe fallback genérico.
- O link do site NUNCA sai na primeira mensagem nem no follow-up — só conforme o roteiro (Estado 4 do SDR, após autorização do cliente). O `site_url` entra no brief só como contexto, e qualquer URL que o modelo vazar é tirada na validação.
- Agente por origem, sem misturar, fail-closed: `site_gerado` → SDR (`22222222-2222-4222-2222-222222222222`); `hunter_b2b` → B2B (`b2b00000-0000-4000-a000-000000000001`). A origem decide na ingestão E no envio (o `agent_id` gravado é ignorado no envio). Boas-vindas (SaaS) e suporte ficam fora da fila.
- A resposta volta para quem abordou: o envio grava o agente da origem como ativo na conversa (`active_ai_agent_id`), e o degrau de origem do `resolve-turn-agent` (0c, acima do roteador) resolve o turno pelo agente do item da fila — imune ao classificador.
- Follow-up (decisão do dono, 03/dez/2026): 2 dias depois do envio, se não responder, dentro da janela de envio. Um follow-up só por abordagem (não encadeia). Se o lead responder, o follow-up é CANCELADO, não falho. Coluna `finalidade` (`abordagem_inicial` | `followup`) em `prospecting_queue_items`.
- Handoff por palavra solta jamais acontece: `para`, `pare`, `parar`, `chega`, `humano`, `humana`, `cancelar` não têm força de handoff (denylist em código; as versões publicadas seguem com as keywords configuradas). Frases específicas (`falar com humano`, `pessoa real`, `atendente`, `stop`, `operador`, `suporte`) seguem valendo. A guarda de robô vale também para o ramo de keywords.
- Falha de envio no canal (`msg.status === "failed"`) falha o ITEM com o motivo do canal — nunca é marcada `sent` e não avança a cadência.
- Correção de dados (migration 9518): os itens `hunter_b2b` com `agent_id` do SDR (22222222) são corrigidos para o B2B (b2b00000) no deploy — só `pending`/`reserved`; o que já foi enviado, falhou ou foi cancelado é histórico.
- A janela NÃO muda: segue 08:00–19:00 seg–sáb. A mudança para 20h é configuração por canal, ainda não confirmada — não entra no código.
- canário autorizado e validado;
- rollback comprovado.
