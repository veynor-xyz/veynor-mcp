/**
 * notify.ts — signup email notifications
 *
 * Fires a "new signup" email to the owner whenever someone registers an API key.
 * Configured entirely via .env — fails silently if SMTP is not set up so it
 * never breaks the registration flow.
 *
 * Required .env vars:
 *   SMTP_HOST      e.g. smtp.gmail.com
 *   SMTP_PORT      e.g. 465 (SSL) or 587 (TLS)
 *   SMTP_USER      your sending address, e.g. stephan.rihs@gmail.com
 *   SMTP_PASS      Gmail app password (not your login password)
 *   NOTIFY_EMAIL   where to send alerts, e.g. stephan@rihs-ventures.com
 */

import nodemailer from "nodemailer";

const {
  SMTP_HOST,
  SMTP_PORT,
  SMTP_USER,
  SMTP_PASS,
  NOTIFY_EMAIL,
} = process.env;

const configured = !!(SMTP_HOST && SMTP_USER && SMTP_PASS && NOTIFY_EMAIL);

const transporter = configured
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(SMTP_PORT ?? 465),
      secure: Number(SMTP_PORT ?? 465) === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    })
  : null;

if (!configured) {
  console.warn("[Notify] SMTP not configured — signup emails disabled. Set SMTP_HOST, SMTP_USER, SMTP_PASS, NOTIFY_EMAIL in .env.");
}

export async function notifyNewSignup(email: string, name?: string, tier = "free"): Promise<void> {
  if (!transporter || !NOTIFY_EMAIL) return;

  try {
    await transporter.sendMail({
      from: `"Veynor MCP" <${SMTP_USER}>`,
      to: NOTIFY_EMAIL,
      subject: `New Veynor signup: ${email}`,
      text: [
        "New API key registered on Veynor MCP.",
        "",
        `Email:  ${email}`,
        `Name:   ${name || "(none)"}`,
        `Tier:   ${tier}`,
        `Time:   ${new Date().toUTCString()}`,
        "",
        "View all keys: ssh to EC2 and run `npm run keygen list`",
      ].join("\n"),
      html: `
        <p style="font-family:monospace;font-size:14px;">
          <strong>New API key registered on Veynor MCP</strong><br><br>
          <b>Email:</b> ${email}<br>
          <b>Name:</b> ${name || "(none)"}<br>
          <b>Tier:</b> ${tier}<br>
          <b>Time:</b> ${new Date().toUTCString()}<br>
        </p>
      `,
    });
    console.log(`[Notify] Signup email sent to ${NOTIFY_EMAIL} for ${email}`);
  } catch (e) {
    console.error("[Notify] Failed to send signup email:", e);
  }
}
