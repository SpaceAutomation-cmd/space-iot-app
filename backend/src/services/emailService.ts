import nodemailer from 'nodemailer';

// ─── Transporter ──────────────────────────────────────────────────────────────

let transporter: nodemailer.Transporter | null = null;

async function getTransporter(): Promise<nodemailer.Transporter> {
  if (transporter) return transporter;

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  } else {
    // Fallback: dynamically-created Ethereal test account — preview URLs logged to console
    const testAccount = await nodemailer.createTestAccount();
    transporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: { user: testAccount.user, pass: testAccount.pass },
    });
    console.warn(`[EmailService] SMTP not configured. Using Ethereal test account: ${testAccount.user}`);
    console.warn('[EmailService] Set SMTP_HOST, SMTP_USER, SMTP_PASS in .env for real delivery.');
  }

  return transporter;
}

const FROM = process.env.SMTP_FROM || 'SpaceIoT <noreply@spaceautotech.com>';

// ─── HTML helpers ─────────────────────────────────────────────────────────────

function baseTemplate(content: string): string {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
</head>
<body style="margin:0;padding:0;background:#060b18;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr>
      <td align="center" style="padding:40px 20px;">
        <table width="480" cellpadding="0" cellspacing="0" style="background:#0d1525;border-radius:16px;border:1px solid rgba(0,229,255,0.15);overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="padding:28px 32px 20px;border-bottom:1px solid rgba(0,229,255,0.08);">
              <span style="font-size:22px;font-weight:700;color:#ffffff;">
                Space<span style="color:#00e5ff;">IoT</span>
              </span>
              <span style="display:block;font-size:10px;color:rgba(255,255,255,0.3);letter-spacing:3px;margin-top:2px;">PLATFORM v2</span>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              ${content}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:20px 32px;border-top:1px solid rgba(255,255,255,0.06);text-align:center;">
              <p style="margin:0;font-size:11px;color:rgba(255,255,255,0.25);">
                © ${new Date().getFullYear()} Space Autotech · support@spaceautotech.com
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function otpEmailContent(otp: string, expiryMinutes: number): string {
  return `
    <p style="margin:0 0 8px;font-size:16px;color:rgba(255,255,255,0.7);">Your verification code</p>
    <h2 style="margin:0 0 24px;font-size:14px;font-weight:400;color:rgba(255,255,255,0.45);">
      Enter this code to verify your email address. It expires in ${expiryMinutes} minutes.
    </h2>
    <div style="text-align:center;margin:0 0 28px;">
      <div style="display:inline-block;background:rgba(0,229,255,0.06);border:1px solid rgba(0,229,255,0.3);border-radius:12px;padding:20px 36px;">
        <span style="font-size:36px;font-weight:700;letter-spacing:12px;color:#00e5ff;font-family:monospace;">${otp}</span>
      </div>
    </div>
    <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.35);text-align:center;">
      If you didn't request this code, you can safely ignore this email.
    </p>`;
}

function passwordResetContent(resetLink: string): string {
  return `
    <p style="margin:0 0 8px;font-size:16px;color:rgba(255,255,255,0.7);">Reset your password</p>
    <p style="margin:0 0 24px;font-size:14px;color:rgba(255,255,255,0.45);">
      We received a request to reset the password for your SpaceIoT account.
      Click the button below to choose a new password. This link expires in 1 hour.
    </p>
    <div style="text-align:center;margin:0 0 28px;">
      <a href="${resetLink}" style="display:inline-block;background:linear-gradient(135deg,#00b8d4,#4f46e5);color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:14px 32px;border-radius:10px;">
        Reset Password
      </a>
    </div>
    <p style="margin:0 0 8px;font-size:12px;color:rgba(255,255,255,0.3);text-align:center;">
      Or copy and paste this link:
    </p>
    <p style="margin:0;font-size:11px;color:rgba(0,229,255,0.6);text-align:center;word-break:break-all;">
      ${resetLink}
    </p>
    <p style="margin:24px 0 0;font-size:13px;color:rgba(255,255,255,0.35);text-align:center;">
      If you didn't request a password reset, you can safely ignore this email.
      Your password will not change.
    </p>`;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Send a 6-digit OTP to the given email address.
 */
export async function sendOTPEmail(to: string, otp: string, expiryMinutes = 10): Promise<void> {
  const html = baseTemplate(otpEmailContent(otp, expiryMinutes));

  try {
    const t = await getTransporter();
    const info = await t.sendMail({
      from: FROM,
      to,
      subject: `${otp} is your SpaceIoT verification code`,
      html,
    });

    // In dev with ethereal, log the preview URL
    if (process.env.NODE_ENV !== 'production') {
      const previewUrl = nodemailer.getTestMessageUrl(info);
      if (previewUrl) console.log(`[EmailService] Preview URL: ${previewUrl}`);
    }
  } catch (err) {
    console.error('[EmailService] Failed to send OTP email:', err);
    throw new Error('Failed to send verification email');
  }
}

/**
 * Send a password-reset link to the given email address.
 */
export async function sendPasswordResetEmail(to: string, resetLink: string): Promise<void> {
  const html = baseTemplate(passwordResetContent(resetLink));

  try {
    const t = await getTransporter();
    const info = await t.sendMail({
      from: FROM,
      to,
      subject: 'Reset your SpaceIoT password',
      html,
    });

    if (process.env.NODE_ENV !== 'production') {
      const previewUrl = nodemailer.getTestMessageUrl(info);
      if (previewUrl) console.log(`[EmailService] Preview URL: ${previewUrl}`);
    }
  } catch (err) {
    console.error('[EmailService] Failed to send password reset email:', err);
    throw new Error('Failed to send password reset email');
  }
}

/**
 * SMS OTP delivery is not implemented. It used to log the plaintext code to the
 * console (SEC-05); it now refuses, so no code is ever generated without a channel.
 */
export class SmsNotConfiguredError extends Error {
  constructor() {
    super('SMS delivery is not configured');
    this.name = 'SmsNotConfiguredError';
  }
}

export async function sendSMSOTP(_phone: string, _otp: string): Promise<void> {
  // TODO: integrate Twilio / AWS SNS here, then re-enable phone OTP in authController.
  throw new SmsNotConfiguredError();
}

// ─── Alarm notifications (Phase 2A) ───────────────────────────────────────────

/** True only when real SMTP delivery is configured (alarm e-mails never use the Ethereal fallback). */
export const isSmtpConfigured = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);

export const escapeHtml = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

export interface AlarmEmailInput {
  severity: string;
  message: string;
  controllerName: string | null;
  channel: string | null;
  tag: string | null;
  value: number | null;
  threshold: number | null;
  unit: string | null;
  raisedAt: string | null;
  deviceId: string;
}

/** Subject + HTML for an alarm e-mail. Every user-configured string is HTML-escaped. */
export function alarmEmailContent(a: AlarmEmailInput, appUrl = process.env.FRONTEND_URL): { subject: string; html: string } {
  const where = a.controllerName ? `${a.controllerName} — ` : '';
  const subject = `[${a.severity}] ${where}${a.message}`.replace(/[\r\n]+/g, ' ').slice(0, 180);
  const row = (k: string, v: string) =>
    `<tr><td style="padding:4px 12px 4px 0;font-size:12px;color:rgba(255,255,255,0.45);">${k}</td><td style="padding:4px 0;font-size:13px;color:#ffffff;">${v}</td></tr>`;
  const unit = a.unit ? ` ${escapeHtml(a.unit)}` : '';
  const base = (appUrl ?? '').replace(/\/+$/, '');
  const link = /^https?:\/\//.test(base) ? `${base}/scada/controllers/${encodeURIComponent(a.deviceId)}` : null;
  const html = baseTemplate(`
    <p style="margin:0 0 6px;font-size:12px;letter-spacing:2px;color:${a.severity === 'CRITICAL' ? '#f87171' : '#fbbf24'};">${escapeHtml(a.severity)} ALARM</p>
    <p style="margin:0 0 18px;font-size:16px;color:#ffffff;">${escapeHtml(a.message)}</p>
    <table cellpadding="0" cellspacing="0">
      ${a.controllerName ? row('Controller', escapeHtml(a.controllerName)) : ''}
      ${a.channel ? row('Channel', escapeHtml(a.tag ? `${a.tag} (${a.channel})` : a.channel)) : ''}
      ${a.value !== null ? row('Value', `${escapeHtml(a.value)}${unit}`) : ''}
      ${a.threshold !== null ? row('Limit', `${escapeHtml(a.threshold)}${unit}`) : ''}
      ${a.raisedAt ? row('Raised', escapeHtml(new Date(a.raisedAt).toUTCString())) : ''}
    </table>
    ${link ? `<p style="margin:22px 0 0;"><a href="${escapeHtml(link)}" style="color:#00e5ff;font-size:13px;">Open the controller and acknowledge</a></p>` : ''}
    <p style="margin:18px 0 0;font-size:11px;color:rgba(255,255,255,0.3);">Further e-mails for this alarm are suppressed during the notification cooldown.</p>`);
  return { subject, html };
}

/** Send one alarm notification. Throws on delivery failure (the caller logs it). */
export async function sendAlarmEmail(to: string, alarm: AlarmEmailInput): Promise<void> {
  const { subject, html } = alarmEmailContent(alarm);
  const t = await getTransporter();
  await t.sendMail({ from: FROM, to, subject, html });
}
