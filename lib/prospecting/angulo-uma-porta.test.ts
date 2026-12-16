import { describe, it, expect } from "vitest";
import { blocoDoAngulo, mensagemSeguraAngulo, validarMensagemAngulo } from "./angulo-sdr";

const link = "https://app.seunegociofralib.site/sites/82/pit-stop/";
const fatos = { nota: "5,0", avaliacoes: "50", concorrenteConferido: null, concorrenteNaoConferido: null, siteUrl: link, temSite: false, segmento: "oficina mecânica", cidade: "Florianópolis" };
let ok = 0, total = 0;
const check = (nome: string, cond: boolean, extra = "") => { total++; if (cond) ok++; console.log(`${cond ? "OK " : "FALHA"} ${nome} ${extra}`); };

// Kevin: dono dentro + nome, sem confirmar sem site -> segura já manda dor+link
const kevin = mensagemSeguraAngulo({ nomeAgente: "Franz", estado: { dono_nome: "Kevin", dono_confirmado_em: "x" } as any, fatos });
check("Kevin dor+link sem esperar confirmação", kevin.includes(link) && /concorrente/.test(kevin), kevin.split("\n")[0]);
// Eduardo: confirmou sem site -> dor+link
const edu = mensagemSeguraAngulo({ nomeAgente: "Franz", estado: { confirmou_sem_site_em: "x" } as any, fatos });
check("Eduardo dor+link", edu.includes(link));
// Bloco do turno manda uma porta
const bloco = blocoDoAngulo({ nomeAgente: "Franz", estado: { dono_confirmado_em: "x" } as any, fatos });
check("bloco uma porta com link", bloco.includes("UMA PORTA") && bloco.includes(link));
// Validador: link+dор para dono passa mesmo fora da etapa antiga
const ctx: any = { estado: 1, nomeAgente: "Franz", fatos, donoConfirmado: true };
check("validador deixa dor+link passar", validarMensagemAngulo(`Kevin, concorrente aqui de perto tem site e cliente que busca pode cair nele.\n\n${link}\n\nO que achou?`, ctx).ok);
// Mentira segue barrada: nota inventada, link de outro, preço abaixo piso, promessa topo
check("nota inventada barra", !validarMensagemAngulo("Vocês têm nota 4,9 com 900 avaliações.", ctx).ok);
check("link de outro barra", !validarMensagemAngulo("Olha: https://app.seunegociofralib.site/sites/82/outro/", ctx).ok);
check("preço abaixo piso barra", !validarMensagemAngulo("Fecho por R$ 300.", { ...ctx, linkJaEnviado: true }).ok);
check("promessa topo barra", !validarMensagemAngulo("Garanto primeiro lugar no Google.", ctx).ok);
// Recusa seca: segura é despedida sem link
const recusa = mensagemSeguraAngulo({ nomeAgente: "Franz", estado: { recusou_em: "x" } as any, fatos });
check("recusa despedida sem link", !recusa.includes(link));
// Atendente: pitch segue barrado
check("pitch atendente barra", !validarMensagemAngulo("Criei um site para o responsável ver.", { ...ctx, donoConfirmado: false }).ok);
describe("uma porta",()=>{it("simulacao",()=>{expect(ok).toBe(total);});});
