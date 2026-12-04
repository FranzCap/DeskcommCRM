-- manifest: Guarda de sessão da Fila B2B + liga/desliga automático por WhatsApp: coluna pausada_por_falta_de_whatsapp em prospecting_campaigns — a marca que separa a pausa AUTOMÁTICA (sem WhatsApp conectado) da pausa manual do tenant; só a automática volta sozinha quando o número voltar. Sem ela o tick não distingue as duas e ou nunca religa, ou desfaz a pausa de quem apertou o botão no admin.

alter table public.prospecting_campaigns
  add column if not exists pausada_por_falta_de_whatsapp boolean not null default false;

comment on column public.prospecting_campaigns.pausada_por_falta_de_whatsapp is
  'A campanha foi pausada por falta de WhatsApp conectado? true = o tick a retoma sozinho quando a sessão voltar a WORKING; false = pausa de quem opera (ou início/retomada/arquivamento) e ninguém a retoma sem clique.';

create index if not exists prospecting_sem_whatsapp_pausada
  on public.prospecting_campaigns (organization_id)
  where status = 'paused' and pausada_por_falta_de_whatsapp;
