-- manifest: Ligação admin → agente (parte A): flag de ativação por tenant em `fralib_tenant_settings` — o bloco CONFIGURACAO DO TENANT só é aplicado quando o tenant está ativo (default false para todos; rollout tenant a tenant, 89 primeiro, por ordem do dono). A cópia continua sendo escrita pelo sync e pelo evento `sdr_config_updated`; nenhum dos dois liga a flag.

ALTER TABLE public.fralib_tenant_settings
  ADD COLUMN IF NOT EXISTS ativo boolean NOT NULL DEFAULT false;
