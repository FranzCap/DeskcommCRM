# Spec — Enriquecimento da Fila B2B: telefone, contato, conversa e canal

Status: proposta, não implementada.
Data: 01/12/2026.
Base: código de `main` em 01/12/2026, migration mais recente `20261130120000_9515`.
PRD de referência: `docs/PRD_FILA_B2B_UNIFICADA_DESKCOMM_2026-11-28.md`.

## 1. O defeito que esta spec fecha

`processarItemFilaB2BNoTick` (`lib/prospecting/fila-b2b-store.ts`) só envia quando o item tem `conversation_id` **e** `channel_session_id`:

```ts
if (item.conversation_id && item.channel_session_id) { /* envia */ }
else { /* devolve sem enviar */ }
```

O ramo `else` não devolve o item para `pending`: deixa em `reserved`, grava `next_send_at`, avança a cadência e responde `{ processed: true, status: "reserved" }`. Dez minutos depois, `recuperarItensPresosEmReserved` o traz de volta para `pending` (ou para `failed`, se `attempts >= 3`). Resultado: o item gira três vezes, queima a cadência anti-ban de um canal que nem existe (`item.channel_session_id ?? "default_channel"`) e morre como `failed` sem dizer por quê.

Nada no DeskcommCRM preenche esses dois campos depois da ingestão: o corpo do ingest não tem telefone, e não existe passo que crie contato ou conversa.

## 2. O que muda no contrato de ingestão

### 2.1 Campo novo: `phone`

Em `app/api/v1/prospecting/queue/ingest/route.ts`, no `ingestItemSchema`:

```ts
phone: z.string().trim().min(8).max(20).optional(),
```

- **Formato aceito**: qualquer grafia que `normalizePhoneBR` (`lib/channels/phone-variants.ts`) entenda — `+5531998966398`, `5531998966398`, `(31) 99896-6398`, `31998966398`.
- **Formato gravado**: E.164 com `+`, celular brasileiro sempre com o nono dígito (`+5531998966398`). É a mesma régua de `contacts.phone_number` (`^\+[0-9]{8,15}$`).
- **Obrigatório ou opcional**: **opcional no schema, obrigatório na prática**. Opcional para não quebrar produtor que já existe; a FraLib passa a mandar sempre. Item sem telefone não é recusado na ingestão, mas nasce sabidamente inutilizável e é parado no enriquecimento (seção 8).
- **Telefone inválido** (presente e que `normalizePhoneBR` não converte): o item é **recusado** na ingestão, com `created: false, reason: "invalid_phone"`. Não entra na fila para morrer depois.

### 2.2 Resposta da ingestão

Cada item de `results[]` ganha um campo `enrichment`:

| valor | significado |
|---|---|
| `pronto` | contato, conversa e canal já gravados no item |
| `pendente_sem_telefone` | item criado sem telefone; será parado no enriquecimento |
| `pendente_falha` | telefone veio, mas o enriquecimento falhou; o motivo está em `last_error` |

O produtor (FraLib) deve tratar `pendente_*` como erro de integração, não como sucesso.

### 2.3 Item antigo sem telefone

Itens já na fila hoje têm `phone_e164` nulo. Eles **não** são apagados nem reescritos pela migration. No primeiro tick após o deploy, cada um é parado em `blocked_enrichment` com `last_error = 'enrichment_sem_telefone'` (seção 8). A migration traz um `UPDATE` opcional (comentado) para parar todos de uma vez, em vez de um por organização por minuto.

## 3. Onde o enriquecimento entra no fluxo

Dois pontos, com papéis diferentes.

### 3.1 Primário: na ingestão (a origem)

`fn_service_begin` é documentada como "chamada NA ORIGEM, nunca no firing" (`supabase/migrations/20260906020000_0222_fronteira_do_atendimento.sql`). A origem da prospecção é a ingestão, não o tick. Por isso o caminho principal enriquece **antes de o item existir**: o item nasce com `contact_id`, `conversation_id` e `channel_session_id` já gravados.

No laço de `POST`, depois de `enfileirarItemFilaB2B` devolver `created: true`:

```ts
const enr = await enriquecerItemFilaB2B(admin, organizationId, {
  queueItemId: res.queueItemId,
  phoneE164,
  origin: item.origin,
  leadId: item.leadId,
  channelSessionId: item.channelSessionId ?? null,
});
```

Falha aqui **não** desfaz o item: ele fica `pending`, com `phone_e164` gravado e o motivo em `last_error`, e o tick tenta de novo (3.2).

### 3.2 Rede de segurança: no tick, DEPOIS da reserva

Para item que chegou sem conversa (antigo, ou que falhou na ingestão), o enriquecimento roda em `processarItemFilaB2BNoTick`, **depois** de `reservarProximoItemFilaB2B` e **antes** de `obterOuCriarLoteAtivo`.

Depois da reserva, e não antes, por dois motivos:

1. A reserva é `FOR UPDATE OF q SKIP LOCKED`: a linha está travada, então dois ticks não enriquecem o mesmo item ao mesmo tempo.
2. Antes da cadência, porque a cadência é por canal (`prospecting_send_batches.channel_session_id`). Enriquecer depois faria o lote ser criado no canal falso `"default_channel"`.

```ts
item = await reservarProximoItemFilaB2B(pool, organizationId, requestId);
if (!item) return { processed: false, reason: "sem_itens_elegiveis" };

// NOVO
if (!item.conversation_id || !item.channel_session_id) {
  const enr = await enriquecerItemFilaB2B(createAdminClient(), organizationId, {
    queueItemId: item.id,
    phoneE164: item.phone_e164,
    origin: item.origin,
    leadId: item.lead_id,
    channelSessionId: item.channel_session_id,
  });
  if (!enr.ok) {
    await pararItemPorEnriquecimento(pool, organizationId, item.id, enr.motivo, requestId);
    return { processed: false, queueItemId: item.id, reason: enr.motivo };
  }
  await gravarEnriquecimento(pool, organizationId, item.id, enr, requestId);
  item = {
    ...item,
    contact_id: enr.contactId,
    conversation_id: enr.conversationId,
    channel_session_id: enr.channelSessionId,
  };
}

const channelSessionId = item.channel_session_id; // sem fallback
```

Duas mudanças obrigatórias junto:

- **remover** `const channelSessionId = item.channel_session_id ?? "default_channel";` — o canal falso deixa de existir;
- **substituir** o ramo `else` do envio por `pararItemPorEnriquecimento(...)`. Ele passa a ser inalcançável; se acontecer, é defeito, e o item para em vez de girar.

Consequência conhecida: como a janela de envio é checada antes da reserva, o enriquecimento de rede de segurança só roda de segunda a sábado, 08:00 às 19:00 (America/Sao_Paulo). O caminho primário (3.1) não tem essa restrição.

## 4. Como localizar contato e conversa

### 4.1 Contato, pelo telefone

Não reimplementar a busca. Usar o que já existe:

```ts
import { canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { encontrarContatoPorTelefoneComBloqueio } from "@/lib/channels/contato-por-telefone";
```

1. `canonico = canonicalPhoneBR(phoneE164)`. Se vazio ou `"unknown"` → `enrichment_telefone_invalido`.
2. `existente = await encontrarContatoPorTelefoneComBloqueio(admin, org, canonico)`. Essa função já resolve as duas grafias do nono dígito e nunca devolve contato fundido.
3. Se `existente`:
   - `is_blocked === true` → `enrichment_contato_bloqueado`;
   - `is_personal === true` → `enrichment_contato_pessoal`;
   - senão, usa `existente.id`.
4. Se não existe, cria:

```ts
const { data, error } = await admin
  .from("contacts")
  .insert({
    organization_id: org,
    phone_number: canonico,
    source: "prospeccao",
    source_metadata: {
      origem: item.origin,
      lead_id: item.leadId,
      queue_item_id: item.queueItemId,
    },
  })
  .select("id")
  .single();
```

5. Se `error.code === "23505"` (índice `uniq_contacts_org_phone`), outra execução criou o contato no meio: buscar de novo e usar o que venceu. É o mesmo tratamento de `lib/voip/resolve-caller.ts`.

`contacts.source` é `text` sem CHECK (spec 02), então `"prospeccao"` é aceito.

### 4.2 Conversa, pelo contato

Não inserir em `conversations` à mão. Usar `beginServiceAtOrigin` (`lib/atendimento/origem.ts`), que chama `fn_service_begin`:

```ts
const boundary = await beginServiceAtOrigin(admin, org, contatoId, item.channelSessionId ?? undefined);
```

O que `fn_service_begin` já garante, e que não deve ser reescrito:

- trava por `(organização, contato)` antes de qualquer leitura;
- recusa contato anonimizado ou fundido (`service_contact_not_found`);
- **reaproveita** a conversa mais recente do contato (opcionalmente filtrada pela sessão) e a reabre se estiver `closed`/`resolved`/`archived`;
- só cria conversa nova quando não existe nenhuma;
- escolhe a sessão de canal quando não recebe uma (seção 5).

### 4.3 Quando criar contato e conversa novos

| situação | contato | conversa |
|---|---|---|
| telefone já cadastrado, com conversa | usa o existente | reusa a mais recente |
| telefone já cadastrado, sem conversa | usa o existente | cria |
| telefone novo | cria | cria |
| contato bloqueado, pessoal, anonimizado ou fundido | não usa | não cria: para o item |

## 5. Qual canal usar quando a organização tem mais de uma sessão

A escolha é do banco, não do código. `fn_service_begin` faz:

```sql
select id into sid from public.channel_sessions
 where organization_id = p_org and archived_at is null
   and (p_session is null or id = p_session)
 order by (status = 'WORKING') desc, created_at
 limit 1;
```

Ou seja: **sessão ativa (`WORKING`) primeiro, a mais antiga entre elas**; sessão arquivada nunca.

Regra do enriquecimento:

1. Se o item já traz `channel_session_id` (veio da ingestão), passar como `p_session`. A conversa fica presa àquele canal.
2. Se não traz, passar `null` e **gravar no item** o `channel_session_id` da conversa devolvida.

O `channel_session_id` **não** vem no retorno de `fn_service_begin`: `fn_service_boundary` devolve `organization_id`, `contact_id`, `conversation_id`, `service_revision`, `demanda_id`, `demanda_revision`, `status`, `demanda_fechada_em` e `service_started_at`. É preciso ler de volta:

```ts
const { data } = await admin
  .from("conversations")
  .select("channel_session_id")
  .eq("organization_id", org)
  .eq("id", boundary.conversation_id)
  .single();
```

## 6. Quando não há sessão de canal ativa

`fn_service_begin` levanta `service_channel_not_found` (errcode `P0002`) quando não existe nenhuma linha em `channel_sessions` com `archived_at is null` para a organização.

Tratamento: `enrichment_sem_canal`. O item é parado em `blocked_enrichment` com esse motivo. **Não** se cria sessão, **não** se usa canal de outra organização, **não** se cai em `"default_channel"`.

Quando o canal voltar, o operador reenfileira (seção 8.4) e o item segue.

## 7. Idempotência: o mesmo lead não gera duas conversas

Três camadas, nesta ordem:

1. **Item**: `prospecting_queue_items.idempotency_key` é `UNIQUE` e calculada como `tenantId:origin:leadId:finalidade` (`gerarIdempotencyKey`). Ingestão repetida não cria item novo.
2. **Contato**: `uniq_contacts_org_phone` (parcial, `where phone_number is not null and is_merged_into is null`) impede dois contatos com o mesmo número na organização. A corrida cai em `23505` e é resolvida relendo.
3. **Conversa**: `fn_service_begin` é idempotente por construção — devolve a conversa mais recente do contato em vez de criar outra. Chamar duas vezes seguidas devolve o mesmo `conversation_id`.

A camada 3 só é idempotente se a **sessão** for a mesma nas duas chamadas. Por isso a regra: **gravar `channel_session_id` no item na mesma transação lógica em que a conversa é criada**, e sempre passá-lo como `p_session` nas tentativas seguintes. Sem isso, um retry depois de o canal A cair poderia abrir uma segunda conversa no canal B.

### 7.1 Guarda contra abordagem dupla

Dois leads diferentes com o mesmo telefone geram dois itens (a chave de idempotência é por `leadId`) e o mesmo contato, logo a mesma conversa. Sem guarda, a pessoa recebe duas abordagens.

Antes de gravar o enriquecimento, verificar se a conversa já recebeu uma mensagem de prospecção:

```sql
select 1
  from public.prospecting_queue_items q
 where q.organization_id = $1
   and q.conversation_id = $2
   and q.status in ('sent', 'sending')
   and q.id <> $3
 limit 1;
```

Se existir → `enrichment_conversa_ja_abordada`, item parado. (Recomendado; ver decisão D3.)

## 8. Falha do enriquecimento: o que gravar e como o item para de girar

### 8.1 Motivos

| motivo | quando |
|---|---|
| `enrichment_sem_telefone` | `phone_e164` nulo |
| `enrichment_telefone_invalido` | `canonicalPhoneBR` não converte |
| `enrichment_sem_canal` | `service_channel_not_found` |
| `enrichment_contato_indisponivel` | `service_contact_not_found` (anonimizado ou fundido) |
| `enrichment_contato_bloqueado` | `contacts.is_blocked = true` |
| `enrichment_contato_pessoal` | `contacts.is_personal = true` |
| `enrichment_conversa_ja_abordada` | guarda 7.1 |
| `enrichment_erro` | qualquer outra exceção |

### 8.2 O que gravar

```sql
update public.prospecting_queue_items
   set status = 'blocked_enrichment',
       last_error = $3,
       updated_at = now()
 where id = $1 and organization_id = $2;
```

e o evento:

```sql
insert into public.prospecting_queue_events
  (organization_id, queue_item_id, event_type, request_id, payload)
values ($1, $2, 'enrichment_failed', $3, jsonb_build_object('motivo', $4));
```

`last_error` guarda **só o motivo**, nunca telefone, nome ou conteúdo. É a mesma régua de PII dos logs (`fila-b2b-regras.ts`).

### 8.3 Por que o item para de girar

O item **nunca** fica em `reserved` depois de uma falha de enriquecimento. Ele vai direto para `blocked_enrichment`, que:

- não é `pending`, então `reservarProximoItemFilaB2B` não o pega;
- não é `reserved`, então `recuperarItensPresosEmReserved` não o toca;
- não é `failed`, então não se confunde com falha de envio.

`attempts` não é decrementado: ele conta reservas, não envios. O item parado não volta a ser reservado, então o número congela.

### 8.4 Reenfileirar depois de corrigir

```sql
update public.prospecting_queue_items
   set status = 'pending',
       last_error = null,
       next_send_at = null,
       updated_at = now()
 where organization_id = $1
   and status = 'blocked_enrichment'
   and last_error = $2;
```

O item volta para a fila e o enriquecimento roda de novo. Se o motivo persistir, ele para outra vez, sem girar.

## 9. Migration

Arquivo: `supabase/migrations/20261201XXXXXX_9516_enriquecimento_fila_b2b.sql` (o timestamp real é o do momento do commit; a versão é **9516**, a próxima depois da `9515`).

**Não aplicar.** Só descrever no PR.

```sql
-- 9516 — enriquecimento da Fila B2B: telefone do lead e estados de bloqueio.

-- 1. Telefone normalizado do lead, gravado na ingestão.
alter table public.prospecting_queue_items
  add column if not exists phone_e164 text;

comment on column public.prospecting_queue_items.phone_e164 is
  'Telefone do lead em E.164 (celular BR sempre com o nono dígito), normalizado na ingestão. NULL = item anterior a esta migration ou produtor que não mandou telefone; o enriquecimento não abre conversa e o item para em blocked_enrichment.';

-- 2. Estado novo: item que não pôde ser enriquecido.
--    Distinto de 'failed' (tentou enviar e o envio falhou).
--    CONFERIR O NOME DA CONSTRAINT ANTES:
--      select conname from pg_constraint
--       where conrelid = 'public.prospecting_queue_items'::regclass
--         and contype = 'c' and pg_get_constraintdef(oid) like '%status%';
alter table public.prospecting_queue_items
  drop constraint if exists prospecting_queue_items_status_check;
alter table public.prospecting_queue_items
  add constraint prospecting_queue_items_status_check
  check (status in (
    'pending', 'reserved', 'sending', 'sent', 'failed', 'replied', 'optout',
    'cancelled', 'blocked_lgpd', 'blocked_enrichment'
  ));

-- 3. Eventos do enriquecimento na trilha.
alter table public.prospecting_queue_events
  drop constraint if exists prospecting_queue_events_event_type_check;
alter table public.prospecting_queue_events
  add constraint prospecting_queue_events_event_type_check
  check (event_type in (
    'created', 'legal_basis_registered', 'reserved', 'sent', 'failed',
    'blocked_lgpd', 'optout', 'revoked', 'cancelled',
    'enriched', 'enrichment_failed'
  ));

-- 4. Índice da varredura de itens que ainda precisam de conversa.
create index if not exists idx_prospecting_queue_items_sem_conversa
  on public.prospecting_queue_items (organization_id, priority desc, created_at)
  where status = 'pending' and conversation_id is null;

-- 5. OPCIONAL (decisão D2): parar de uma vez os itens antigos sem telefone,
--    em vez de deixar o primeiro tick parar um por organização por minuto.
-- update public.prospecting_queue_items
--    set status = 'blocked_enrichment',
--        last_error = 'enrichment_sem_telefone',
--        updated_at = now()
--  where status = 'pending' and phone_e164 is null;
```

Nada de `NOT NULL`, nada de backfill obrigatório, nada de `DROP`. A migration é aditiva e idempotente, exceto os dois pares `drop constraint`/`add constraint`, que exigem o nome correto (passo 2 do comentário).

## 10. Testes

Todos em `lib/prospecting/fila-b2b-enriquecimento.test.ts` (co-localizado, como `fila-b2b.test.ts`), com `vitest` e o `admin` mockado.

| # | teste | prova |
|---|---|---|
| T1 | item com `phone_e164` e sem conversa grava `contact_id`, `conversation_id` e `channel_session_id` | caminho feliz |
| T2 | item sem `phone_e164` vira `blocked_enrichment` com `last_error='enrichment_sem_telefone'` e evento `enrichment_failed` | item antigo para de girar |
| T3 | `canonicalPhoneBR` devolve vazio vira `enrichment_telefone_invalido` | telefone lixo não vira contato |
| T4 | contato já existe: **não** insere em `contacts` | sem duplicata |
| T5 | insert de contato devolve `23505`: relê e usa o vencedor | corrida |
| T6 | `fn_service_begin` levanta `service_channel_not_found` vira `enrichment_sem_canal` | sem canal não inventa |
| T7 | `fn_service_begin` levanta `service_contact_not_found` vira `enrichment_contato_indisponivel` | contato fundido ou anonimizado |
| T8 | contato com `is_blocked` vira `enrichment_contato_bloqueado` | LGPD |
| T9 | duas chamadas seguidas com o mesmo telefone devolvem o mesmo `conversation_id` | idempotência |
| T10 | item com `channel_session_id` passa como `p_session` | canal fixado |
| T11 | item sem `channel_session_id` grava o da conversa | canal escolhido pelo banco |
| T12 | conversa já tem item `sent` vira `enrichment_conversa_ja_abordada` | sem abordagem dupla |
| T13 | `processarItemFilaB2BNoTick` com item sem conversa e enriquecimento falhando: o item **não** fica `reserved` | o defeito original não volta |
| T14 | `processarItemFilaB2BNoTick` com item enriquecido cria o lote com o `channel_session_id` real, nunca `"default_channel"` | cadência no canal certo |
| T15 | ingestão com `phone` inválido devolve `created:false, reason:"invalid_phone"` | contrato |
| T16 | ingestão sem `phone` devolve `created:true, enrichment:"pendente_sem_telefone"` | contrato |

Teste de banco (se houver harness em `tests/db/`): T17 — `fn_service_begin` chamada duas vezes para o mesmo contato devolve o mesmo `conversation_id` e não cria segunda linha em `conversations`.

## 11. Ordem de implementação (um PR por etapa)

Cada etapa é pequena, testável sozinha e não deixa a `main` pior do que estava.

**PR 1 — Migration 9516 (só SQL).**
`phone_e164`, `blocked_enrichment`, eventos `enriched` e `enrichment_failed`, índice. Sem código. Teste: aplicar em banco de ensaio e conferir que um `insert` com `status='blocked_enrichment'` passa e que a constraint antiga não sobrou.

**PR 2 — Contrato de ingestão.**
`phone` no schema, `normalizePhoneBR`, `invalid_phone`, `phone_e164` no `INSERT` de `enfileirarItemFilaB2B`, campo `enrichment` na resposta. Testes T15 e T16. Ainda não enriquece: o item nasce `pending` sem conversa, como hoje.

**PR 3 — Módulo de enriquecimento.**
`lib/prospecting/fila-b2b-enriquecimento.ts` com `enriquecerItemFilaB2B`, `gravarEnriquecimento` e `pararItemPorEnriquecimento`. Testes T1 a T12. Nada chama o módulo ainda.

**PR 4 — Tick: rede de segurança e fim do círculo.**
Chamada em `processarItemFilaB2BNoTick` depois da reserva, remoção do `"default_channel"`, `else` do envio vira `pararItemPorEnriquecimento`. Testes T13 e T14. **Este é o PR que fecha o defeito.**

**PR 5 — Ingestão enriquece na origem.**
Chamada no laço do `POST`, `enrichment` preenchido de verdade. Teste de integração do caminho completo.

**PR 6 — Reenfileiramento e visibilidade.**
Rota ou comando para `blocked_enrichment` (seção 8.4) e o motivo na tela da fila. Sem isso, o operador vê o item parado e não sabe o que fazer.

Cada PR leva seu `.changes/9516-*.md` no formato do repositório (`impacto`, `secao`, `titulo`).

## 12. Decisões pendentes

- **D1 — `phone` obrigatório?** Hoje a spec o deixa opcional para não quebrar produtor existente. Se a FraLib for o único produtor, dá para torná-lo obrigatório e recusar item sem telefone já na ingestão. Recomendo opcional agora, obrigatório no PR 5.
- **D2 — parar os itens antigos de uma vez?** O `UPDATE` comentado da seção 9 faz isso na migration. Sem ele, o primeiro tick para um item por organização por minuto. Recomendo rodar o `UPDATE`.
- **D3 — guarda de abordagem dupla (7.1) entra?** Custa uma consulta por item e evita duas abordagens à mesma pessoa. Recomendo sim.
- **D4 — nome do estado.** `blocked_enrichment` é claro, mas exige a tela tratar mais um status. A alternativa é reusar `failed` com `last_error` começando em `enrichment_`, sem migration de constraint. Recomendo `blocked_enrichment`.
- **D5 — enriquecer fora da janela?** A rede de segurança só roda dentro da janela de envio. Se quiser a fila enriquecida de madrugada, o enriquecimento precisa subir para antes da checagem de janela, num passo próprio.
