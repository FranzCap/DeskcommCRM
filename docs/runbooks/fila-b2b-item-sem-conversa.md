# Runbook — Fila B2B: item sem conversa ou sem canal

Correção do PR #6. Para quem opera: **nada a fazer**. Não há migration, não há
variável nova e nenhum item é apagado. O que muda é o que acontece com o item
que não tem como ser enviado.

---

## 1. O que estava errado

`processarItemFilaB2BNoTick`, em `lib/prospecting/fila-b2b-store.ts`, reservava o
item, descobria que ele não tinha `conversation_id` ou `channel_session_id`,
devolvia para `pending` com `next_send_at` e respondia `status: "reserved"`. Na
rodada seguinte o mesmo item era reservado outra vez. Duas consequências:

- o item nunca saía da fila e nunca era enviado;
- cada volta chamava `avancarCadenciaAposEnvio`, então o lote anti-ban andava
  sem nenhuma mensagem ter saído, e os itens que **tinham** conversa esperavam
  mais.

## 2. O que muda

| Antes | Depois |
|---|---|
| item sem conversa ou canal era reservado e devolvido | sai como `failed`, com o motivo em `last_error` |
| cada volta consumia cadência anti-ban | não toca em `prospecting_send_batches` |
| o `next_send_at` dos outros itens era empurrado | não mexe no `next_send_at` de ninguém |

Motivos gravados em `last_error`: `sem_conversa`, `sem_canal` e
`sem_conversa_e_sem_canal`. O mesmo motivo vai no `payload` do evento `failed`
em `prospecting_queue_events`.

O bloqueio roda **antes** da reserva, uma vez por organização por rodada. Usa o
status `failed` e a coluna `last_error`, que já existem no CHECK de
`prospecting_queue_items` — por isso não há migration.

## 3. Deploy

O caminho normal **não constrói nada na VPS**: o CI publica a imagem no GHCR e a
VPS só puxa. O detalhe está em [`deploy.md`](deploy.md).

### 3.1 Caminho normal

1. Merge do PR na `main`. O workflow `.github/workflows/publish-image.yml`
   publica as quatro imagens (`deskcommcrm`, `deskcomm-worker`,
   `deskcomm-scheduler`, `deskcomm-voice-agent`) na mesma versão.
2. Na VPS:

```bash
cd /var/www/crm
bash hostgator-setup-kit/update.sh --to vX.Y.Z
```

Troque `vX.Y.Z` pela release publicada. **Não use `latest`**: ele segue o topo da
`main`, não a última release.

### 3.2 Exceção: construir na VPS

Só quando for preciso validar em produção antes de a imagem oficial existir.

```bash
cd /var/www/crm
APP_IMAGE=deskcomm-app:local docker compose \
  -f docker-compose.prod.yml -f docker-compose.build.yml --env-file .env build app

APP_IMAGE=deskcomm-app:local APP_PULL_POLICY=never docker compose \
  -f docker-compose.prod.yml -f docker-compose.traefik.yml --env-file .env up -d app
```

Os dois `-f` do `up -d` são obrigatórios: sem o `docker-compose.traefik.yml` o
contêiner sobe sem as labels de roteamento e o domínio inteiro responde 404.

## 4. Verificação depois do deploy

```bash
# 1) o contêiner subiu?
docker compose -f docker-compose.prod.yml ps app

# 2) o domínio responde?
curl -s -o /dev/null -w "%{http_code}\n" https://<DOMAIN>/
# esperado: 200 (ou 307 para quem já tem sessão)

# 3) o cron da prospecção responde?
curl -s -H "Authorization: Bearer $INTERNAL_CRON_SECRET" \
  https://<DOMAIN>/api/v1/cron/prospecting
# esperado: {"ok":true,...}
# 403 = credencial errada; 500 traz a causa no corpo
```

No banco, a prova de que o bloqueio está agindo:

```sql
-- itens que saíram por falta de conversa ou canal, por motivo
select last_error, count(*)
from public.prospecting_queue_items
where status = 'failed'
  and last_error in ('sem_conversa', 'sem_canal', 'sem_conversa_e_sem_canal')
group by last_error;

-- não sobrou item pendente impossível de enviar
select count(*) as pendentes_sem_conversa_ou_canal
from public.prospecting_queue_items
where status = 'pending'
  and (conversation_id is null or channel_session_id is null);
-- esperado: 0 depois da primeira rodada
```

## 5. Se der errado: voltar atrás

O código não muda schema, então voltar é só voltar a imagem:

```bash
cd /var/www/crm
bash hostgator-setup-kit/update.sh --to v<versão-anterior>
```

Se o problema for a fila parada e você precisar destravar na hora, o item
bloqueado pode voltar para a fila **depois** de ganhar conversa e canal:

```sql
update public.prospecting_queue_items
set status = 'pending', last_error = null, next_send_at = null, updated_at = now()
where id = '<uuid-do-item>' and status = 'failed';
```

Não faça isso em lote: item sem conversa volta a ser bloqueado na rodada
seguinte, e o que você ganha é só o log.

## 6. O que precisa estar verdadeiro para a fila drenar

O tick roda a cada minuto, mas **uma organização por rodada e um item por
organização**. Se a fila não anda, é uma destas seis coisas. Confira na ordem.

### 6.1 A organização está operante

`tickProspecting`, em `lib/prospecting/worker.ts`, só pega organização que passa
em `public.fn_org_operante` — a mesma régua de `organizations.status = 'active'`.
Suspensa, redigida ou arquivada não prospecta.

```sql
select id, name, status, public.fn_org_operante(id) as operante
from public.organizations
where id = '<organization_id>';
-- esperado: operante = true
```

### 6.2 Existe campanha rodando

```sql
select id, status, search_status, pausada_pela_janela, error, updated_at
from public.prospecting_campaigns
where organization_id = '<organization_id>';
-- esperado: status = 'running' (ou pausada_pela_janela = true)
```

A consulta do tick é literalmente esta:

```sql
select pc.organization_id
from prospecting_campaigns pc
where (pc.status = 'running'
    or pc.search_status in ('starting', 'running')
    or pc.pausada_pela_janela)
  and public.fn_org_operante(pc.organization_id)
group by pc.organization_id
order by min(pc.updated_at)
limit 20;
```

Se a organização não aparece nessa consulta, o tick nem chega na fila.

### 6.3 A instalação não está ociosa

A rota do cron sai antes de tudo quando não há campanha de prospecção na
instalação (`recursoOcioso("prospeccao")`, em
`app/api/v1/cron/prospecting/route.ts`). A resposta é
`{"pulado":"recurso_ocioso"}`. Se você vê isso, o problema é 6.2, não a fila.

### 6.4 Os itens têm conversa e canal

```sql
select status, count(*)
from public.prospecting_queue_items
where organization_id = '<organization_id>'
group by status;

select count(*) as pendentes_sem_conversa_ou_canal
from public.prospecting_queue_items
where organization_id = '<organization_id>'
  and status = 'pending'
  and (conversation_id is null or channel_session_id is null);
-- esperado: 0
```

Item `pending` sem conversa ou sem canal não é mais reservado: ele é bloqueado
na rodada seguinte, com o motivo em `last_error`. Se a contagem não for zero, o
cron não está rodando — volte a 6.1 a 6.3.

### 6.5 A base legal não foi revogada

A reserva exige `prospecting_legal_bases.revoked_at IS NULL`. Opt-out do lead
revoga a base e cancela os itens.

```sql
select q.id, q.status, b.revoked_at, b.revocation_reason
from public.prospecting_queue_items q
join public.prospecting_legal_bases b on b.id = q.legal_basis_id
where q.organization_id = '<organization_id>'
  and q.status = 'pending'
  and b.revoked_at is not null;
-- esperado: 0 linhas
```

### 6.6 A janela e a cadência anti-ban

- Janela: segunda a sábado, 08:00–19:00 em `America/Sao_Paulo`. Domingo não
  envia. Fora da janela o tick responde `fora_da_janela_sao_paulo`.
- Cadência: 180 a 240 segundos entre mensagens e 600 a 900 segundos de pausa
  entre lotes. O primeiro lote tem 3 mensagens; do segundo em diante, 2 ou 3.
  As regras estão em `lib/prospecting/fila-b2b-regras.ts`.

```sql
select channel_session_id, status, batch_number, messages_in_batch,
       target_batch_size, next_send_at, pause_until
from public.prospecting_send_batches
where organization_id = '<organization_id>'
order by created_at desc
limit 5;
```

`pause_until` no futuro é lote em pausa, e é o esperado. `next_send_at` no
futuro é o intervalo entre mensagens, também esperado.

### 6.7 O que o log diz

```bash
docker compose -f docker-compose.prod.yml logs --since 30m app \
  | grep -E 'fila-b2b|prospecting'
```

- `[fila-b2b] itens bloqueados por falta de conversa ou canal` — a correção
  agindo; traz `bloqueados` e o `organization_id`.
- `[fila-b2b] envio real concluído no tick` — saiu mensagem.
- `[prospecting] processamento da fila b2b no tick encontrou erro não-bloqueante`
  — a fila falhou e a campanha seguiu; o campo `error` diz o motivo.
