/**
 * O NASCIMENTO SOLAR — grava o modelo de `modelo.ts` numa empresa nova,
 * reaproveitando as peças nativas: o funil que o gatilho semeou é trocado
 * pela mesma função do onboarding (`fn_aplicar_quadro_do_onboarding`), o robô
 * é o agente padrão (`is_default`) publicado pela mesma receita
 * (`publishFirstVersion`) e a campanha é uma linha comum de `campaigns`.
 * Nenhuma tabela nova, nenhum fork do cadastro.
 *
 * Idempotente por construção, não por promessa:
 *  - o marcador `settings.solar` é gravado ANTES das peças, com
 *    `completo: false`; uma falha no meio deixa o marcador incompleto e a
 *    próxima entrada retoma daqui em vez de nascer outra empresa;
 *  - cada peça confere antes de escrever (etapas já solares não são
 *    trocadas, campo já presente não duplica, agente padrão existente não é
 *    sobrescrito, campanha com o mesmo nome não nasce de novo);
 *  - marcador completo = nada a fazer. Empresa que já anda não é reescrita
 *    por uma versão nova do modelo.
 *
 * Service role, como o resto do provisionamento: quem acabou de se cadastrar
 * ainda não enxerga a própria empresa por RLS. O `organization_id` vem do
 * provisionamento do cadastro (JWT validado), nunca do corpo de requisição.
 */
import { audit } from "@/lib/audit";
import { publishFirstVersion, type PublishOutcome } from "@/lib/ai/agents/first-publication";
import { listSelectableChannels } from "@/lib/channels/selectable";
import { slugDeNome } from "@/lib/leads/stage-editing";
import { etapasParaGravar } from "@/lib/onboarding/proposta-de-funil";
import type { createAdminClient } from "@/lib/supabase/admin";
import {
  APARANCIA_SOLAR,
  CAMPANHA_SOLAR,
  CAMPOS_DO_LEAD_SOLAR,
  FUNIL_SOLAR,
  MARCA_SOLAR,
  corpoDaCampanhaSolar,
  VERSAO_DO_MODELO_SOLAR,
  VERSAO_DO_TEXTO_SOLAR,
  interfaceDaEmpresaSolar,
  marcadorSolarDe,
  primeiroNome,
  textoDoRoboSolar,
  type MarcadorSolar,
} from "./modelo";

type Admin = ReturnType<typeof createAdminClient>;

export interface NascimentoSolar {
  organizationId: string;
  userId: string;
  /** Nome completo de quem se cadastrou — dele sai o nome do robô. */
  nomeCompleto?: string | null;
}

function objeto(valor: unknown): Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor)
    ? (valor as Record<string, unknown>)
    : {};
}

/** Nome da organização solar, com o reserva de quem chama. Um lugar só. */
function nomeDaOrganizacao(
  organizacao: { display_name?: unknown },
  reserva = "sua empresa",
): string {
  return String(organizacao.display_name ?? reserva);
}

async function lerEmpresa(admin: Admin, orgId: string) {
  const { data, error } = await admin
    .from("organizations")
    .select("display_name, settings, interface_settings")
    .eq("id", orgId)
    .maybeSingle();
  if (error) throw new Error(`solar: leitura da empresa falhou: ${error.message}`);
  if (!data) throw new Error("solar: empresa não encontrada para provisionar");
  return data;
}

async function gravarSettings(admin: Admin, orgId: string, settings: Record<string, unknown>) {
  const { error } = await admin.from("organizations").update({ settings }).eq("id", orgId);
  if (error) throw new Error(`solar: gravar settings falhou: ${error.message}`);
}

/**
 * Lê `settings` fresco, aplica a mudança e grava — nunca escreve a partir de
 * uma cópia velha. `settings.solar` também guarda chaves de outras frentes
 * (permissões do robô, regras de visita) e `settings` inteiro tem outros
 * escritores; sobrescrever com a leitura do início do nascimento apagaria o
 * que entrou no meio.
 */
async function atualizarSettings(
  admin: Admin,
  orgId: string,
  mudar: (settings: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const empresa = await lerEmpresa(admin, orgId);
  const novo = mudar(objeto(empresa.settings));
  await gravarSettings(admin, orgId, novo);
  return novo;
}

/**
 * Troca o quadro semeado pelo funil solar e declara os campos do lead.
 *
 * A troca passa pela função do onboarding porque ela é transacional e recusa
 * os dois casos que destruiriam dado (funil com negócios, etapa presa a
 * webhook). Recusa aqui é erro alto: empresa solar com quadro de e-commerce
 * é exatamente o defeito que este nascimento existe para impedir, e o
 * marcador incompleto faz a próxima entrada tentar de novo.
 */
async function montarFunilSolar(admin: Admin, orgId: string): Promise<string> {
  const { data: funil, error } = await admin
    .from("crm_pipelines")
    .select("id, slug, settings")
    .eq("organization_id", orgId)
    .eq("is_default", true)
    .eq("is_archived", false)
    .maybeSingle();
  if (error) throw new Error(`solar: leitura do funil falhou: ${error.message}`);
  if (!funil) throw new Error("solar: empresa sem funil padrão para montar o quadro solar");

  const etapas = etapasParaGravar(FUNIL_SOLAR, slugDeNome);
  const { data: atuais, error: erroEtapas } = await admin
    .from("crm_stages")
    .select("slug")
    .eq("organization_id", orgId)
    .eq("pipeline_id", funil.id)
    .eq("is_archived", false)
    .order("position");
  if (erroEtapas) throw new Error(`solar: leitura das etapas falhou: ${erroEtapas.message}`);

  const jaSolar =
    (atuais ?? []).length === etapas.length &&
    (atuais ?? []).every((e, i) => e.slug === etapas[i]?.slug);

  if (!jaSolar) {
    const { data: outros } = await admin
      .from("crm_pipelines")
      .select("slug")
      .eq("organization_id", orgId)
      .neq("id", funil.id);
    const slug = slugDeNome(
      FUNIL_SOLAR.nome,
      (outros ?? []).map((p) => String(p.slug ?? "")),
      "funil",
    );
    const { data: resposta, error: erroRpc } = await admin.rpc("fn_aplicar_quadro_do_onboarding", {
      p_organization_id: orgId,
      p_pipeline_id: funil.id,
      p_nome: FUNIL_SOLAR.nome,
      p_slug: slug,
      p_etapas: etapas.map((e) => ({
        nome: e.nome,
        slug: e.slug,
        position: e.position,
        is_won: e.is_won,
        is_lost: e.is_lost,
        agent_stage_hint: e.agent_stage_hint,
      })),
    });
    if (erroRpc) throw new Error(`solar: montar o funil falhou: ${erroRpc.message}`);
    const r = objeto(resposta);
    if (r.ok !== true) {
      throw new Error(`solar: montar o funil foi recusado (${String(r.motivo ?? "sem motivo")})`);
    }
  }

  // Campos: acrescenta os que faltam, preserva os que já existem — inclusive
  // um campo solar que o dono já tenha ajustado numa retomada.
  const settingsDoFunil = objeto(funil.settings);
  const camposAtuais = Array.isArray(settingsDoFunil.fields) ? settingsDoFunil.fields : [];
  const chaves = new Set(camposAtuais.map((c) => (objeto(c).key as string | undefined) ?? ""));
  const faltantes = CAMPOS_DO_LEAD_SOLAR.filter((c) => !chaves.has(c.key));
  if (faltantes.length > 0) {
    const { error: erroCampos } = await admin
      .from("crm_pipelines")
      .update({ settings: { ...settingsDoFunil, fields: [...camposAtuais, ...faltantes] } })
      .eq("id", funil.id)
      .eq("organization_id", orgId);
    if (erroCampos)
      throw new Error(`solar: declarar os campos do lead falhou: ${erroCampos.message}`);
  }
  return funil.id as string;
}

/** O robô: agente padrão da empresa, criado uma vez e nunca sobrescrito. */
async function garantirRoboSolar(
  admin: Admin,
  orgId: string,
  userId: string,
  marcador: MarcadorSolar,
  empresa: string,
): Promise<{ id: string; published_version_id: string | null }> {
  const { data: existente, error } = await admin
    .from("ai_agents")
    .select("id, published_version_id")
    .eq("organization_id", orgId)
    .eq("is_default", true)
    .maybeSingle();
  if (error) throw new Error(`solar: leitura do robô falhou: ${error.message}`);
  if (existente) return existente;

  const { data, error: erroInsert } = await admin
    .from("ai_agents")
    .insert({
      organization_id: orgId,
      name: marcador.nome_do_robo,
      system_prompt: textoDoRoboSolar({
        nomeDoRobo: marcador.nome_do_robo,
        empresa,
        cidadeArea: marcador.cidade_area,
      }),
      kind: "mcp_agent",
      is_default: true,
      is_active: true,
      created_by: userId,
    })
    .select("id, published_version_id")
    .single();
  if (erroInsert || !data) {
    throw new Error(`solar: criar o robô falhou: ${erroInsert?.message ?? "sem linha"}`);
  }
  return data;
}

/**
 * Materializa a campanha em rascunho quando já existe número. Sem número,
 * ela continua só no desenho (`settings.solar.campanha`) — a tabela exige
 * canal, e inventar um canal para a campanha nascer seria pior que esperar
 * a conexão, que é o momento em que ela faz sentido.
 */
async function garantirCampanhaSolar(
  admin: Admin,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const canais = await listSelectableChannels(admin, orgId);
  const canal = canais[0];
  if (!canal) return false;

  const { data: existente, error } = await admin
    .from("campaigns")
    .select("id")
    .eq("organization_id", orgId)
    .eq("name", CAMPANHA_SOLAR.nome)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`solar: leitura da campanha falhou: ${error.message}`);
  if (existente) return true;

  const empresa = await lerEmpresa(admin, orgId);
  const { error: erroInsert } = await admin.from("campaigns").insert({
    organization_id: orgId,
    name: CAMPANHA_SOLAR.nome,
    description: CAMPANHA_SOLAR.descricao,
    status: CAMPANHA_SOLAR.status,
    channel_session_id: canal.id,
    message_body: corpoDaCampanhaSolar(nomeDaOrganizacao(empresa, "")),
    base_legal: CAMPANHA_SOLAR.base_legal,
    lia_ref: CAMPANHA_SOLAR.lia_ref,
    teto_diario: CAMPANHA_SOLAR.teto_diario,
    janela_inicio_hora: CAMPANHA_SOLAR.janela_inicio_hora,
    janela_fim_hora: CAMPANHA_SOLAR.janela_fim_hora,
    intervalo_segundos: CAMPANHA_SOLAR.intervalo_segundos,
    created_by: userId,
  });
  if (erroInsert)
    throw new Error(`solar: criar a campanha em rascunho falhou: ${erroInsert.message}`);
  return true;
}

/**
 * Faz a empresa nascer solar — ou retoma um nascimento que parou no meio.
 * Devolve `jaEstava` quando o marcador já estava completo (nada foi tocado).
 */
export async function provisionarEmpresaSolar(
  admin: Admin,
  input: NascimentoSolar,
): Promise<{ jaEstava: boolean }> {
  const empresa = await lerEmpresa(admin, input.organizationId);
  const settings = objeto(empresa.settings);
  const marcadorAtual = marcadorSolarDe(settings);
  if (marcadorAtual?.completo) return { jaEstava: true };

  const marcador: MarcadorSolar = marcadorAtual ?? {
    versao_modelo: VERSAO_DO_MODELO_SOLAR,
    versao_texto: VERSAO_DO_TEXTO_SOLAR,
    completo: false,
    nome_do_robo: primeiroNome(input.nomeCompleto),
    campanha: CAMPANHA_SOLAR,
  };

  // Marcador primeiro, incompleto: se qualquer peça abaixo falhar, a próxima
  // entrada sabe que esta empresa é solar e retoma, em vez de tratá-la como
  // empresa comum já pronta. Marca e aparência só entram se a empresa ainda
  // não tem nenhuma — escolha do dono não é sobrescrita numa retomada. O
  // marcador existente é preservado por cima do desenho: chaves que outras
  // frentes gravaram dentro de `settings.solar` não somem no nascimento.
  await atualizarSettings(admin, input.organizationId, (atuais) => ({
    ...atuais,
    solar: { ...objeto(atuais.solar), ...marcador },
    ...(atuais.branding ? {} : { branding: { ...MARCA_SOLAR } }),
    ...(atuais.aparencia ? {} : { aparencia: { ...APARANCIA_SOLAR } }),
  }));

  if (!marcadorAtual) {
    const { error } = await admin
      .from("organizations")
      .update({ interface_settings: interfaceDaEmpresaSolar() })
      .eq("id", input.organizationId);
    if (error) throw new Error(`solar: interface enxuta falhou: ${error.message}`);
  }

  await montarFunilSolar(admin, input.organizationId);
  await garantirRoboSolar(
    admin,
    input.organizationId,
    input.userId,
    marcador,
    nomeDaOrganizacao(empresa),
  );
  await garantirCampanhaSolar(admin, input.organizationId, input.userId);

  await atualizarSettings(admin, input.organizationId, (atuais) => ({
    ...atuais,
    solar: { ...objeto(atuais.solar), ...marcador, completo: true },
  }));

  void audit({
    action: "solar.empresa_provisionada",
    actorUserId: input.userId,
    organizationId: input.organizationId,
    resourceType: "organization",
    resourceId: input.organizationId,
    bypassedRls: true,
    metadata: {
      versao_modelo: marcador.versao_modelo,
      versao_texto: marcador.versao_texto,
      retomada: Boolean(marcadorAtual),
    },
  });
  return { jaEstava: false };
}

/**
 * As três respostas do onboarding solar: nome da empresa, cidade/área e nome
 * do robô. Atualiza o marcador e, enquanto o robô ainda não foi publicado,
 * o nome e o texto dele — depois de publicado, trocar o texto é publicar
 * versão nova pelo editor, não reescrever a que está no ar por baixo.
 */
export async function registrarRespostasSolares(
  admin: Admin,
  input: { organizationId: string; empresa: string; cidadeArea: string; nomeDoRobo: string },
): Promise<void> {
  const empresa = await lerEmpresa(admin, input.organizationId);
  const settings = objeto(empresa.settings);
  const marcador = marcadorSolarDe(settings);
  if (!marcador) return; // empresa não-solar: o onboarding comum não passa por aqui

  const nomeDoRobo = input.nomeDoRobo.trim() || marcador.nome_do_robo;
  const cidadeArea = input.cidadeArea.trim();
  const novoMarcador: MarcadorSolar = {
    ...marcador,
    nome_do_robo: nomeDoRobo,
    ...(cidadeArea ? { cidade_area: cidadeArea } : {}),
  };
  await atualizarSettings(admin, input.organizationId, (atuais) => ({
    ...atuais,
    solar: { ...objeto(atuais.solar), ...novoMarcador },
  }));

  const { data: robo } = await admin
    .from("ai_agents")
    .select("id, published_version_id")
    .eq("organization_id", input.organizationId)
    .eq("is_default", true)
    .maybeSingle();
  if (robo && !robo.published_version_id) {
    const { error } = await admin
      .from("ai_agents")
      .update({
        name: nomeDoRobo,
        system_prompt: textoDoRoboSolar({
          nomeDoRobo,
          empresa: input.empresa,
          cidadeArea: cidadeArea || marcador.cidade_area,
        }),
      })
      .eq("id", robo.id)
      .eq("organization_id", input.organizationId);
    if (error) throw new Error(`solar: atualizar o robô com as respostas falhou: ${error.message}`);
  }
}

/**
 * Conectou o WhatsApp, o robô acende: publica a primeira versão do agente
 * padrão pela receita nativa e materializa a campanha em rascunho agora que
 * existe número. Idempotente — publicar de novo e campanha duplicada já são
 * recusados pelas peças reaproveitadas. Empresa não-solar: nada acontece.
 */
export async function acenderRoboSolar(
  admin: Admin,
  input: { organizationId: string; userId: string },
): Promise<{ solar: boolean; publicacao?: PublishOutcome; campanha?: boolean }> {
  const empresa = await lerEmpresa(admin, input.organizationId);
  const marcador = marcadorSolarDe(empresa.settings);
  if (!marcador) return { solar: false };

  const robo = await garantirRoboSolar(
    admin,
    input.organizationId,
    input.userId,
    marcador,
    nomeDaOrganizacao(empresa),
  );
  const { data: linha } = await admin
    .from("ai_agents")
    .select("system_prompt")
    .eq("id", robo.id)
    .eq("organization_id", input.organizationId)
    .maybeSingle();
  const prompt =
    (linha?.system_prompt as string | null) ||
    textoDoRoboSolar({
      nomeDoRobo: marcador.nome_do_robo,
      empresa: nomeDaOrganizacao(empresa),
      cidadeArea: marcador.cidade_area,
    });

  const publicacao = await publishFirstVersion(
    admin,
    input.organizationId,
    robo,
    prompt,
    input.userId,
  );
  const campanha = await garantirCampanhaSolar(admin, input.organizationId, input.userId);

  if (publicacao.published) {
    void audit({
      action: "solar.robo_acendido",
      actorUserId: input.userId,
      organizationId: input.organizationId,
      resourceType: "ai_agent",
      resourceId: robo.id,
      bypassedRls: true,
      metadata: { campanha_em_rascunho: campanha },
    });
  }
  return { solar: true, publicacao, campanha };
}
