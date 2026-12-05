#!/usr/bin/env bash
# Prova o overlay que liga o CRM à rede do FraLib no mesmo host
# (docker-compose.fralib-rede.yml).
#
#   bash tests/shell/rede-fralib.test.sh
#
# Problema: o LLM do CRM passa pelo `omniroute`, nome que só resolve dentro da
# rede `fralib_default` (a rede default do compose da FraLib). Ligar à mão
# (`docker network connect`) some a cada `up -d` que recria o contêiner —
# aconteceu em 11 deploys seguidos, e depois de cada um alguém tinha que
# religar a rede à mão para o agente voltar a responder.
#
# O que está sob prova:
#   1. O overlay existe e liga SÓ app e worker à rede externa `fralib_default`.
#   2. O nome da rede é literal (sem variável) e a rede é `external: true` —
#      sem ela, o `up -d` morre em vez de subir com o LLM silenciosamente
#      quebrado (fail-closed; o pré-voo do deploy confere antes).
#   3. O arquivo base não foi tocado: app e worker continuam só na `internal`
#      nele, e ele não menciona `fralib_default` nem `omniroute`.
#   4. O merge base + overlay soma as redes (não substitui): app e worker
#      terminam nas DUAS redes. Medido com simulação YAML (python3+PyYAML,
#      regra do Compose para listas: acrescenta os itens únicos) e, quando
#      há `docker` na máquina, com o `docker compose config` de verdade.
#   5. O overlay não publica porta nem usa `network_mode: host`.
#
# Não há `docker` nesta VM — o `config` real é o pré-voo do deploy (desenho
# §5/§7.1), que confere o renderizado antes de qualquer recreate.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OVERLAY="$REPO_ROOT/docker-compose.fralib-rede.yml"
BASE="$REPO_ROOT/docker-compose.prod.yml"
FAILS=0

check() {  # check <descrição> <comando...>
  if "${@:2}"; then printf "  ✓ %s\n" "$1"; else printf "  ✗ %s\n" "$1"; FAILS=$((FAILS + 1)); fi
}

echo "── 1. O overlay existe e liga só app e worker"
check "o arquivo existe na raiz" test -f "$OVERLAY"
check "liga o serviço app" grep -q "^  app:" "$OVERLAY"
check "liga o serviço worker" grep -q "^  worker:" "$OVERLAY"
check "não toca o scheduler" bash -c "! grep -q '^  scheduler:' \"$OVERLAY\""
check "não toca nenhum outro serviço" \
  bash -c "test \"\$(grep -cE '^  [a-z-]+:' \"$OVERLAY\")\" -eq 2"
check "a rede é externa" grep -q "external: true" "$OVERLAY"
check "o nome da rede é literal (sem variável)" bash -c "! grep -q '\${' \"$OVERLAY\""

echo "── 2. O arquivo base não foi tocado"
check "o base não menciona fralib_default" bash -c "! grep -q 'fralib_default' \"$BASE\""
check "o base não menciona omniroute" bash -c "! grep -q 'omniroute' \"$BASE\""
check "o base mantém o app só na internal" grep -q "networks: \[internal\]" "$BASE"

echo "── 3. O merge soma as redes (simulação YAML)"
MERGE_PY="$(mktemp)"
cat > "$MERGE_PY" <<'PYEOF'
import sys, yaml
base = yaml.safe_load(open(sys.argv[1]))
over = yaml.safe_load(open(sys.argv[2]))
def redes(doc, svc):
    v = (doc.get("services", {}).get(svc, {}) or {}).get("networks") or []
    return list(v) if isinstance(v, list) else list(v.keys())
ok = True
for svc in ("app", "worker"):
    merged = list(dict.fromkeys(redes(base, svc) + redes(over, svc)))
    if set(merged) != {"internal", "fralib_default"}:
        print(f"{svc}: merge = {merged} (esperado internal + fralib_default)")
        ok = False
for svc in ("scheduler", "waha", "redis", "caddy"):
    if "fralib_default" in redes(over, svc):
        print(f"{svc}: o overlay não deveria tocar este serviço")
        ok = False
sys.exit(0 if ok else 1)
PYEOF
check "app e worker terminam nas duas redes; nenhum outro serviço é tocado" \
  python3 "$MERGE_PY" "$BASE" "$OVERLAY"
rm -f "$MERGE_PY"

echo "── 4. O config real, quando há docker"
if command -v docker >/dev/null 2>&1; then
  # O base declara `env_file: .env` em app/worker/scheduler: sem um .env no
  # diretório do projeto o `config` morre em "env file ... not found" e o
  # renderizado sai vazio — foi o vermelho do CI (o checkout não tem .env).
  # Copia os dois arquivos para um diretório temporário com um .env vazio,
  # como os outros testes que rodam `docker compose config` de verdade.
  CFG="$(mktemp -d)"
  cp "$BASE" "$OVERLAY" "$CFG/"
  : > "$CFG/.env"
  RENDERED="$(cd "$CFG" && docker compose -f docker-compose.prod.yml -f docker-compose.fralib-rede.yml config 2>/dev/null)"; RC=$?
  rm -rf "$CFG"
  check "docker compose config sai 0 (base + overlay)" test "$RC" -eq 0
  check "docker compose config renderiza app nas duas redes" \
    bash -c "printf %s \"\$1\" | python3 -c \"import sys,yaml; d=yaml.safe_load(sys.stdin); n=d['services']['app']['networks']; assert set(n)=={'internal','fralib_default'}, n\"" _ "$RENDERED"
  check "docker compose config renderiza worker nas duas redes" \
    bash -c "printf %s \"\$1\" | python3 -c \"import sys,yaml; d=yaml.safe_load(sys.stdin); n=d['services']['worker']['networks']; assert set(n)=={'internal','fralib_default'}, n\"" _ "$RENDERED"
  check "docker compose config deixa o scheduler só na internal" \
    bash -c "printf %s \"\$1\" | python3 -c \"import sys,yaml; d=yaml.safe_load(sys.stdin); n=d['services']['scheduler']['networks']; assert set(n)=={'internal'}, n\"" _ "$RENDERED"
else
  echo "  (sem docker nesta máquina — o config real é o pré-voo do deploy)"
fi

echo "── 5. O overlay não expõe nada"
check "sem ports:" bash -c "! grep -q 'ports:' \"$OVERLAY\""
check "sem network_mode: host" bash -c "! grep -q 'network_mode' \"$OVERLAY\""

echo
if [ "$FAILS" -eq 0 ]; then echo "OK — todas as provas passaram."; else echo "FALHOU — $FAILS prova(s)."; fi
exit $((FAILS > 0))
