/**
 * VARREDURA ÚNICA — leads com mensagem falhada por número sem WhatsApp (H2O).
 *
 * O hook do tick (Parte 5) NÃO dispara retroativamente: o item do H2O já está
 * `sent` com a mensagem falhada, e qualquer outro lead nessa situação também
 * não vai ter o card movido sozinho. Esta varredura lista quem são, para o
 * operador decidir o que fazer com cada um (falar com o Caio, corrigir o
 * telefone, descartar o lead) — ela só REPORTA, não move nada.
 *
 *   pnpm ops:sem-whatsapp [--org <uuid>] [--dias 90] [--limite 200]
 *
 * Na VPS (a imagem do worker tem o código e o tsx; o `.env` entra por env_file):
 *
 *   docker compose -f docker-compose.prod.yml run --rm --no-deps worker \
 *     node --import tsx scripts/varredura-numero-sem-whatsapp.ts
 *
 * Só leitura (`default_transaction_read_only`): uma escrita acidental vira erro.
 * O telefone NÃO sai no relatório (regra da casa: nunca logar telefone) — o lead
 * é identificado pelo título, pelo `fralib_lead_<id>` e pelos ids do CRM.
 */
import pg from "pg";
import { z } from "zod";

const Args = z.object({
  org: z.string().uuid().optional(),
  dias: z.coerce.number().int().min(1).max(3650).default(90),
  limite: z.coerce.number().int().min(1).max(1000).default(200),
});

function lerArgs(argv: string[]): z.infer<typeof Args> {
  const opcao = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return Args.parse({ org: opcao("org"), dias: opcao("dias"), limite: opcao("limite") });
}

interface LinhaAfetada {
  message_id: string;
  organization_id: string;
  created_at: string;
  contato: string | null;
  crm_lead_id: string | null;
  lead: string | null;
  fralib_external_id: string | null;
  queue_item_id: string | null;
  queue_status: string | null;
  queue_origin: string | null;
}

const SQL_AFETADOS = `
  SELECT m.id AS message_id, m.organization_id, m.created_at,
         c.display_name AS contato,
         l.id AS crm_lead_id, l.title AS lead, l.external_id AS fralib_external_id,
         q.id AS queue_item_id, q.status AS queue_status, q.origin AS queue_origin
    FROM public.messages m
    LEFT JOIN public.contacts c
      ON c.id = m.contact_id AND c.organization_id = m.organization_id
    LEFT JOIN LATERAL (
      SELECT id, title, external_id FROM public.crm_leads
       WHERE organization_id = m.organization_id AND contact_id = m.contact_id
       ORDER BY updated_at DESC LIMIT 1
    ) l ON true
    LEFT JOIN LATERAL (
      SELECT id, status, origin FROM public.prospecting_queue_items
       WHERE organization_id = m.organization_id AND lead_id = l.id
       ORDER BY created_at DESC LIMIT 1
    ) q ON true
   WHERE m.error_code = 'numero_sem_whatsapp'
     AND ($1::uuid IS NULL OR m.organization_id = $1)
     AND m.created_at >= now() - ($2 || ' days')::interval
   ORDER BY m.created_at DESC
   LIMIT $3
`;

function escrever(texto: string): void {
  process.stdout.write(`${texto}\n`);
}

async function main(): Promise<void> {
  const args = lerArgs(process.argv.slice(2));
  const url = process.env.SUPABASE_DB_URL ?? "";
  if (url === "") {
    process.stderr.write("SUPABASE_DB_URL ausente — este script lê direto do Postgres.\n");
    process.exitCode = 2;
    return;
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: 2,
    options: "-c default_transaction_read_only=on",
  });
  try {
    const { rows } = await pool.query<LinhaAfetada>(SQL_AFETADOS, [
      args.org ?? null,
      String(args.dias),
      args.limite,
    ]);
    escrever(
      `MENSAGENS FALHADAS POR numero_sem_whatsapp (últimos ${args.dias} dias${args.org ? `, org ${args.org}` : ""})`,
    );
    if (rows.length === 0) {
      escrever("  nenhuma — nada a revisar");
      return;
    }
    for (const r of rows) {
      escrever(
        `  ${r.created_at} msg=${r.message_id} org=${r.organization_id} ` +
          `contato=${r.contato ?? "?"} lead=${r.lead ?? "?"} ` +
          `crm_lead=${r.crm_lead_id ?? "?"} fralib=${r.fralib_external_id ?? "?"} ` +
          `fila=${r.queue_item_id ?? "?"}:${r.queue_status ?? "?"}:${r.queue_origin ?? "?"}`,
      );
    }
    escrever("");
    const leads = new Set(rows.map((r) => r.crm_lead_id).filter((id): id is string => id !== null));
    const orgs = new Set(rows.map((r) => r.organization_id));
    escrever(`TOTAL: ${rows.length} mensagem(ns), ${leads.size} lead(s), ${orgs.size} org(s)`);
    escrever(
      "O que fazer: para cada lead, validar o telefone com o Caio (o fixo pode ter " +
        "WhatsApp Business) e corrigir ou descartar — o hook do tick não age retroativamente.",
    );
  } finally {
    await pool.end();
  }
}

void main().catch((err: unknown) => {
  process.stderr.write(`varredura falhou: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
