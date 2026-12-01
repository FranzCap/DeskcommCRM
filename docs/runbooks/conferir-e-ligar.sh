#!/usr/bin/env bash
# =============================================================================
# DeskcommCRM · Fila B2B — conferir as seis condições e ligar a campanha
#
# Dois blocos, nesta ordem. O BLOCO 1 só lê: não escreve, não reinicia, não
# apaga e não puxa imagem. O BLOCO 2 ESCREVE no banco e só roda com
# autorização de quem opera.
#
# Complementa docs/runbooks/fila-b2b-item-sem-conversa.md, que trata do item
# que não tem como ser enviado. Este trata do outro silêncio: a fila com itens
# bons que não drena.
#
# As seis condições que o tickProspecting exige ao mesmo tempo:
#   1. organização operante (fn_org_operante / organizations.status = 'active')
#   2. campanha que não deixa a rota ociosa (running, search starting/running,
#      ou pausada_pela_janela)
#   3. item pending com conversation_id E channel_session_id
#   4. sessão do WAHA em WORKING
#   5. scheduler e worker de pé
#   6. migration aplicada
# =============================================================================


# =============================================================================
# BLOCO 1 — SÓ LEITURA
# Confere as seis condições e imprime uma tabela de SIM/NÃO com o valor
# encontrado ao lado. Não escreve, não reinicia, não apaga, não puxa imagem:
# pode rodar quantas vezes quiser.
#
# Descobre sozinho: a pasta da instalação, os contêineres pelo rótulo do
# compose (o nome muda com a pasta, com -p e com a variante), o contêiner do
# Postgres e a versão de migration esperada no próprio checkout.
#
# Não consegue confirmar sem o servidor, e por isso mostra em vez de decidir:
# a qual organização cada sessão do WAHA pertence, e se a janela da campanha
# está aberta agora.
# =============================================================================
set -uo pipefail

achar_projeto() {
  local c
  for c in . ./deskcommcrm /root/DeskcommCRM /root/deskcommcrm /opt/deskcommcrm /var/www/crm; do
    [ -f "$c/docker-compose.prod.yml" ] && { (cd "$c" && pwd); return 0; }
  done
  c="$(find /root /opt /home /var/www -maxdepth 4 -name docker-compose.prod.yml 2>/dev/null | head -1)"
  [ -n "$c" ] && { dirname "$c"; return 0; }
  return 1
}
PROJ="$(achar_projeto)" || { echo "nao achei a pasta da instalacao (a que tem docker-compose.prod.yml)"; exit 2; }
cd "$PROJ" || exit 2

svc()    { docker ps -a --filter "label=com.docker.compose.service=$1" --format '{{.Names}}' | head -1; }
estado() { docker ps -a --filter "label=com.docker.compose.service=$1" --format '{{.Status}}' | head -1; }

DB="$(docker ps --format '{{.Names}}' | grep -E 'supabase-db' | head -1)"
SCHED="$(svc scheduler)"
WORKER="$(svc worker)"

q() { docker exec -i "$DB" psql -U postgres -d postgres -tA -v ON_ERROR_STOP=1 -c "$1" 2>/dev/null; }

# 1 · organizacao ativa
ORGS="$(q "select coalesce(string_agg(distinct coalesce(o.display_name, o.id::text) || ' (' || o.status || ')', ', '), 'nenhuma org na fila') from public.organizations o where o.id in (select organization_id from public.prospecting_queue_items);")"
ORGS_PARADAS="$(q "select count(*) from public.organizations o where o.id in (select organization_id from public.prospecting_queue_items) and not public.fn_org_operante(o.id);")"

# 2 · campanha que nao deixa a rota ociosa
CAMPS="$(q "select coalesce(string_agg(pc.name || ' [' || pc.status || '/' || pc.search_status || case when pc.pausada_pela_janela then ' - pausada pela janela' else '' end || ']', ', '), 'nenhuma campanha') from public.prospecting_campaigns pc where public.fn_org_operante(pc.organization_id);")"
CAMPS_OK="$(q "select count(*) from public.prospecting_campaigns pc where (pc.status = 'running' or pc.search_status in ('starting','running') or pc.pausada_pela_janela) and public.fn_org_operante(pc.organization_id);")"

# 3 · itens pending com conversa E canal
FILA_OK="$(q "select count(*) filter (where conversation_id is not null and channel_session_id is not null) from public.prospecting_queue_items where status = 'pending';")"
FILA_TOT="$(q "select count(*) from public.prospecting_queue_items where status = 'pending';")"

# 4 · sessao do WAHA em WORKING
# O WAHA nao publica porta. O curl roda DENTRO do scheduler, que esta na rede
# internal com o servico waha e tem curl na imagem: o mesmo endereco que o
# worker usa em WAHA_API_BASE_URL.
WAHA_ESQUEMA="http"; WAHA_SVC="waha"; WAHA_PORTA="3000"
WAHA_ALVO="${WAHA_ESQUEMA}://${WAHA_SVC}:${WAHA_PORTA}/api/sessions"
WAHA_KEY="$(grep -E '^WAHA_API_KEY=' .env 2>/dev/null | head -1 | sed -e 's/^WAHA_API_KEY=//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
WAHA_JSON=""
[ -n "$SCHED" ] && WAHA_JSON="$(docker exec -T "$SCHED" curl -fsS -m 10 -H "X-Api-Key: $WAHA_KEY" "$WAHA_ALVO" 2>/dev/null)"
WAHA_LISTA="$(printf '%s' "$WAHA_JSON" | tr -d '\n' | sed 's/},{/}\n{/g' | while IFS= read -r o; do
  n="$(printf '%s' "$o" | grep -oE '"(name|session)"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed -E 's/.*"([^"]*)"$/\1/')"
  s="$(printf '%s' "$o" | grep -oE '"status"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed -E 's/.*"([^"]*)"$/\1/')"
  [ -n "$n" ] && printf '%s=%s ' "$n" "$s"
done)"

# 5 · scheduler e worker de pe
EST_SCHED="$(estado scheduler)"
EST_WORKER="$(estado worker)"

# 6 · migration aplicada
MIG_DB="$(q "select max(version) from supabase_migrations.schema_migrations;")"
MIG_REPO="$(ls supabase/migrations 2>/dev/null | sort | tail -1 | cut -d_ -f1)"

# o veredito
C1="NAO"; [ "${ORGS_PARADAS:-x}" = "0" ] && C1="SIM"
C2="NAO"; [ "${CAMPS_OK:-0}" -gt 0 ] 2>/dev/null && C2="SIM"
C3="NAO"; [ "${FILA_OK:-0}" -gt 0 ] 2>/dev/null && C3="SIM"
C4="NAO"; case "$WAHA_LISTA" in *"=WORKING"*) C4="SIM";; esac
C5="NAO"; case "$EST_SCHED" in *Up*) case "$EST_WORKER" in *Up*) C5="SIM";; esac;; esac
C6="NAO"; [ -n "$MIG_DB" ] && [ "$MIG_DB" = "$MIG_REPO" ] && C6="SIM"

printf '\n%-3s %-42s %-4s %s\n' "#" "CONDICAO" "OK" "VALOR ENCONTRADO"
printf '%s\n' "------------------------------------------------------------------------------------------"
printf '%-3s %-42s %-4s %s\n' "1" "Organizacao ativa" "$C1" "${ORGS:-nao consegui ler}"
printf '%-3s %-42s %-4s %s\n' "2" "Campanha que nao deixa a rota ociosa" "$C2" "${CAMPS:-nao consegui ler}"
printf '%-3s %-42s %-4s %s\n' "3" "Itens pending com conversa e canal" "$C3" "${FILA_OK:-?} de ${FILA_TOT:-?}"
printf '%-3s %-42s %-4s %s\n' "4" "Sessao do WAHA em WORKING" "$C4" "${WAHA_LISTA:-nao consegui consultar o WAHA}"
printf '%-3s %-42s %-4s %s\n' "5" "Scheduler e worker de pe" "$C5" "scheduler: ${EST_SCHED:-ausente} | worker: ${EST_WORKER:-ausente}"
printf '%-3s %-42s %-4s %s\n' "6" "Migration aplicada" "$C6" "banco: ${MIG_DB:-?} | repo: ${MIG_REPO:-?}"
printf '\n'


# =============================================================================
# BLOCO 2 — LIGAR / DESLIGAR a campanha
#
# ATENCAO: ESTE BLOCO ESCREVE NO BANCO. Rode so com autorizacao de quem opera.
#
# O que o UPDATE de ligar muda:
#   - status vai para 'running' e a campanha passa a ser consumida pelo tick de
#     minuto em minuto: a partir dai as mensagens saem de verdade;
#   - pausada_pela_janela volta a false e error volta a NULL (a invariante da
#     janela: todo caminho que devolve a campanha a running limpa a marca);
#   - channel_down_since volta a NULL.
#
# O que pode recusar o UPDATE, e nesse caso nada muda:
#   - outra campanha running no mesmo numero: o indice unico
#     prospecting_one_running_canal e (organization_id, channel_session_id)
#     where status = 'running'. O UPDATE falha com 23505;
#   - channel_session_id nulo: a constraint
#     prospecting_campaigns_running_tem_canal recusa;
#   - organizacao nao operante: o tick pula a organizacao inteira mesmo com a
#     campanha running. Confira a condicao 1 do Bloco 1 antes.
#
# E o que desfaz o comando sozinho, em ate um minuto: se a campanha tiver
# janela (config->'janela', com dias, inicio e fim no fuso de
# organizations.timezone) e agora estiver fora dela, o proprio tick pausa de
# novo, com pausada_pela_janela = true. O passo 1 abaixo mostra a janela antes
# de voce ligar.
# =============================================================================
set -uo pipefail
cd /var/www/crm   # ajuste para a pasta da instalacao

DB="$(docker ps --format '{{.Names}}' | grep -E 'supabase-db' | head -1)"
q() { docker exec -i "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "$1"; }

CAMPAIGN_ID="COLE-O-ID-AQUI"
[ "$CAMPAIGN_ID" = "COLE-O-ID-AQUI" ] && { echo "preencha CAMPAIGN_ID"; exit 2; }

# 1. O que vai mudar — leia antes de ligar
q "select id, name, status, search_status, pausada_pela_janela,
          channel_session_id, config->'janela' as janela, error
     from public.prospecting_campaigns where id = '$CAMPAIGN_ID';"

# 2. LIGAR
q "update public.prospecting_campaigns
      set status = 'running',
          pausada_pela_janela = false,
          error = null,
          channel_down_since = null,
          updated_at = now()
    where id = '$CAMPAIGN_ID' and status <> 'running'
    returning id, name, status, channel_session_id, updated_at;"

# 3. DESLIGAR — volta ao estado de antes
q "update public.prospecting_campaigns
      set status = 'paused',
          pausada_pela_janela = false,
          updated_at = now()
    where id = '$CAMPAIGN_ID' and status = 'running'
    returning id, name, status, updated_at;"


# =============================================================================
# DEPOIS DE LIGAR
# 1. Rode o Bloco 1 de novo: as condicoes 1 a 6 devem sair todas SIM.
# 2. Espere a virada de minuto e confira a fila andando:
#      docker exec -i "$(docker ps --format '{{.Names}}' | grep -E 'supabase-db' | head -1)" \
#        psql -U postgres -d postgres -c \
#        "select status, count(*) from public.prospecting_queue_items group by 1 order by 2 desc;"
# 3. Se a condicao 3 continuar NAO, o problema nao e a campanha: os itens
#    pending nao tem conversa ou canal. E o caso do
#    docs/runbooks/fila-b2b-item-sem-conversa.md.
#
# Para o diagnostico mais largo (containers, Supabase, Redis, WAHA e a saude do
# app), o proprio repositorio traz hostgator-setup-kit/healthcheck.sh e
# hostgator-setup-kit/diagnostico.sh. Este arquivo nao os substitui: ele
# responde so "por que a fila nao drena".
# =============================================================================
