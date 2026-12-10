import { beforeEach, describe, expect, it, vi } from "vitest";

import { sendEmail } from "./roteador";

const mocks = vi.hoisted(() => ({
  smtpConfig: vi.fn(),
  smtpConfigurado: vi.fn(),
  enviarPorSmtp: vi.fn(),
  resendConfigurada: vi.fn(),
  enviarPelaResend: vi.fn(),
}));

vi.mock("@/lib/email/config", () => ({ getSmtpConfig: mocks.smtpConfig }));
vi.mock("@/lib/email/resend", () => ({
  isEmailConfigured: mocks.resendConfigurada,
  sendEmail: mocks.enviarPelaResend,
}));
vi.mock("@/lib/email/smtp", () => ({
  isSmtpConfigured: mocks.smtpConfigurado,
  sendEmail: mocks.enviarPorSmtp,
}));

const base = {
  to: "destinatario@synthetic.test",
  subject: "Assunto sintético",
  html: "<p>Corpo sintético</p>",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.smtpConfig.mockResolvedValue({ host: "smtp.synthetic.test" });
  mocks.enviarPorSmtp.mockResolvedValue({ ok: true, id: "smtp-1" });
  mocks.enviarPelaResend.mockResolvedValue({ ok: true, id: "resend-1" });
});

describe("roteador de e-mail (BCC)", () => {
  it("SMTP configurado: o BCC vai no mesmo envio, sem passar pela Resend", async () => {
    mocks.smtpConfigurado.mockReturnValue(true);
    const resultado = await sendEmail({ ...base, bcc: "copia@synthetic.test" });
    expect(resultado).toEqual({ ok: true, id: "smtp-1", via: "smtp" });
    expect(mocks.enviarPorSmtp).toHaveBeenCalledTimes(1);
    expect(mocks.enviarPorSmtp).toHaveBeenCalledWith(
      expect.objectContaining({ to: base.to, bcc: "copia@synthetic.test" }),
    );
    expect(mocks.enviarPelaResend).not.toHaveBeenCalled();
  });

  it("SMTP ausente: o BCC vai no mesmo envio pela Resend", async () => {
    mocks.smtpConfigurado.mockReturnValue(false);
    const resultado = await sendEmail({ ...base, bcc: ["copia@synthetic.test"] });
    expect(resultado).toEqual({ ok: true, id: "resend-1", via: "resend" });
    expect(mocks.enviarPelaResend).toHaveBeenCalledTimes(1);
    expect(mocks.enviarPelaResend).toHaveBeenCalledWith(
      expect.objectContaining({ to: base.to, bcc: ["copia@synthetic.test"] }),
    );
    expect(mocks.enviarPorSmtp).not.toHaveBeenCalled();
  });

  it("sem BCC, o envio segue idêntico ao de antes (bcc indefinido)", async () => {
    mocks.smtpConfigurado.mockReturnValue(true);
    await sendEmail(base);
    const args = mocks.enviarPorSmtp.mock.calls[0]![0];
    expect(args.bcc).toBeUndefined();
  });
});
