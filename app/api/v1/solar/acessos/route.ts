import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { bufToBytea, encryptKey } from "@/lib/crypto/aes_gcm";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET/POST /api/v1/solar/acessos — acesso da operação a sistema externo da
 * empresa (i.Sales, portais). Usuário próprio da operação, criado pela
 * empresa; a senha é cifrada (AES-256-GCM, o mesmo padrão das credenciais
 * de IA) e NUNCA volta para o frontend depois de salva — a leitura nem
 * seleciona as colunas da senha, e o grant do banco também não.
 */
const COLUNAS_SEGURAS =
  "id, sistema, rotulo, url, usuario, senha_last4, status, criado_por_user_id, revogado_por_user_id, revogado_em, created_at, updated_at";

const criarSchema = z
  .object({
    sistema: z.string().trim().min(1).max(80),
    rotulo: z.string().trim().max(120).nullable().optional(),
    url: z.string().trim().url().max(500).nullable().optional(),
    usuario: z.string().trim().min(1).max(200),
    senha: z.string().min(1).max(500),
  })
  .strict();

export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("manager", { requestId, resource: "solar_acessos" });
  if (!auth.ok) return auth.response;
  const db = createAdminClient();
  const [{ data, error }, { data: registros }] = await Promise.all([
    db
      .from("solar_acessos_externos")
      .select(COLUNAS_SEGURAS)
      .eq("organization_id", auth.org.orgId)
      .order("created_at", { ascending: false })
      .limit(100),
    db
      .from("solar_acessos_externos_registros")
      .select("id, acesso_id, quem_user_id, quem_kind, o_que, detalhe, created_at")
      .eq("organization_id", auth.org.orgId)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);
  if (error)
    return fail("internal_error", "Não foi possível listar os acessos.", 500, { requestId });
  return ok({ acessos: data ?? [], registros: registros ?? [] }, { requestId });
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("manager", { requestId, resource: "solar_acessos" });
  if (!auth.ok) return auth.response;

  const corpo = criarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Acesso inválido.", 400, {
      requestId,
      details: corpo.error.flatten(),
    });
  }

  let cifrada: ReturnType<typeof encryptKey>;
  try {
    cifrada = encryptKey(corpo.data.senha);
  } catch {
    // Sem chave de cifragem configurada, nada é gravado — nunca em claro.
    return fail(
      "internal_error",
      "A cifragem de senhas não está configurada nesta instalação.",
      500,
      {
        requestId,
      },
    );
  }

  const db = createAdminClient();
  const { data, error } = await db
    .from("solar_acessos_externos")
    .insert({
      organization_id: auth.org.orgId,
      sistema: corpo.data.sistema,
      rotulo: corpo.data.rotulo ?? null,
      url: corpo.data.url ?? null,
      usuario: corpo.data.usuario,
      senha_encrypted: bufToBytea(cifrada.ciphertext),
      senha_iv: bufToBytea(cifrada.iv),
      senha_tag: bufToBytea(cifrada.tag),
      senha_last4: cifrada.last4,
      status: "pendente",
      criado_por_user_id: auth.user.id,
    })
    .select(COLUNAS_SEGURAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível cadastrar o acesso.", 500, { requestId });
  }

  await db.from("solar_acessos_externos_registros").insert({
    organization_id: auth.org.orgId,
    acesso_id: data.id,
    quem_user_id: auth.user.id,
    quem_kind: "empresa",
    o_que: "cadastrou",
    detalhe: corpo.data.sistema,
  });

  void audit({
    action: "solar.acesso_externo_cadastrado",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_acessos_externos",
    resourceId: data.id,
    requestId,
    metadata: { sistema: corpo.data.sistema },
  });
  return ok(data, { status: 201, requestId });
}
