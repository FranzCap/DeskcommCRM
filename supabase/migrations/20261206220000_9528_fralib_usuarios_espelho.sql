-- manifest: Espelho de usuários da FraLib por telefone (`fralib_usuarios_espelho`) — a fonte da checagem de identidade do degrau -1 da regra do 92 (decisões (b)/(c), 06/dez/2026): o turno do 92 vê se o telefone do contato está no espelho e, se estiver, o agente de suporte atende. Tabela só do servidor, sem `organization_id` (o mapa é telefone → tenant, global à instalação); a ponte da FraLib alimenta o espelho (cadastro e troca de telefone) e o backfill o preenche — este arquivo só cria a tabela.
-- =============================================================================
-- Migration 9528: espelho de usuários da FraLib por telefone
-- =============================================================================
--
-- A checagem "é usuário?" NÃO lê o banco da FraLib (`fralib-postgres-1`,
-- `public.users`) — outro servidor, outro Postgres — e não faz HTTP no
-- caminho quente do turno. A fonte é este espelho no próprio banco do CRM,
-- no molde da cópia por tenant (`fralib_tenant_settings`, 9519).
--
-- A chave é o telefone CANÔNICO: DDD + 9 dígitos (11 dígitos). O cadastro
-- da FraLib guarda o telefone em dois formatos — o novo (11 dígitos) e o
-- antigo, sem o nono dígito (10 dígitos; o do Rudinei, 82, está assim) — e
-- o contato do CRM chega com DDI e nos dois formatos. A função
-- `normalizarTelefoneParaEspelho` (`lib/agent-engine/agent/usuario-fralib.ts`)
-- aplica a regra dos dois lados: móvel antigo (8 dígitos começando com 6–9)
-- ganha o `9` depois do DDD (é a MESMA linha — o nono dígito foi prependido
-- a todo móvel); fixo (começando com 2–5) NÃO ganha. Quem escreve o espelho
-- (ponte/backfill, lado FraLib) grava a chave já canônica; a leitura aqui
-- aplica a mesma função. Sem DDD não há chave.
--
-- A presença no espelho é o que decide — o `status` NÃO filtra: usuário com
-- plano vencido que escreve pedindo ajuda é caso de suporte (é quem chama
-- para renovar), não de venda. O `status` é informativo, para o agente e
-- para o relatório.
--
-- Idempotente: `create table if not exists`, `enable row level security`,
-- `revoke`/`grant` e o `create index` com `if not exists`. Reaplicar não
-- toca em nada.

create table if not exists public.fralib_usuarios_espelho (
  telefone_normalizado text primary key,
  tenant_id integer not null,
  status text not null,
  atualizado_em timestamptz not null default now()
);

alter table public.fralib_usuarios_espelho enable row level security;

revoke all on public.fralib_usuarios_espelho from anon, authenticated, public;

grant select, insert, update, delete on public.fralib_usuarios_espelho to service_role;
