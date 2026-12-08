import nodemailer from "nodemailer";
import ejs from "ejs";
import path from "path";
import fs from "node:fs/promises";
import { fileURLToPath } from "url";
import storeConfig from "../shared/store.config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const mailRetryLimit = 2; // SMTP attempts after Brevo is unavailable/over quota
const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const BREVO_TIMEOUT_MS = positiveInt(process.env.BREVO_TIMEOUT_MS, 10000);

const transportConfig = {
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: process.env.SMTP_PORT || 587,
  secure: parseInt(process.env.SMTP_PORT) == 465, // true for 465, false for others
  auth: {
    user: storeConfig.contact.email.support, // Your email address
    pass: process.env.EMAIL_PASS,
  },
  pool: true, // Keep connections open
  maxConnections: 5,
  maxMessages: 100,
  family: 4, // Use IPv4
  /* Bound the fallback so a host with blocked/unreachable SMTP fails fast
   * instead of hanging the auth request that triggered the email. */
  connectionTimeout: positiveInt(process.env.SMTP_CONNECTION_TIMEOUT, 10000),
  greetingTimeout: positiveInt(process.env.SMTP_GREETING_TIMEOUT, 10000),
  socketTimeout: positiveInt(process.env.SMTP_SOCKET_TIMEOUT, 15000),
};

// 1. Create reusable transporter (Singleton)
const transporter = nodemailer.createTransport(transportConfig);

/* Render (and similar free hosts) block outbound SMTP, so Brevo's HTTPS
 * API is the primary path. SMTP stays as a fallback for environments
 * where the API is unreachable, rate-limited, or not configured. */
function brevoApiKey() {
  return String(process.env.BREVO_API_KEY ?? "").trim();
}

function senderIdentity() {
  return {
    email: String(
      process.env.BREVO_SENDER_EMAIL ?? storeConfig.contact.email.support,
    ).trim(),
    name: String(process.env.BREVO_SENDER_NAME ?? storeConfig.brand.name.en).trim(),
  };
}

function verifyTransporter(debug = true) {
  if (debug) {
    console.log("🔍 Verifying email transporter...");
  }
  transporter.verify((error, success) => {
    if (error) {
      if (debug) console.error("❌ Email Transporter Error:", error);
      if (error.code === "ETIMEDOUT") {
        if (debug)
          console.error("Retrying transporter verification in 1 seconds...");
        setTimeout(verifyTransporter, 1000); // Retry after 1 seconds
      }
    } else {
      if (debug) console.log("✅ Email Transporter is ready to send messages");
    }

    if (success && debug) {
      console.log("✅ Email Transporter verified successfully");
    }
  });
}

/* Brevo expects base64 payloads, not nodemailer attachment objects. */
async function toBrevoAttachments(attachments = []) {
  const converted = [];
  for (const attachment of attachments) {
    try {
      let content = attachment?.content;
      if (content == null && attachment?.path) {
        content = await fs.readFile(attachment.path);
      }
      if (content == null) continue;

      if (typeof content === "string") content = Buffer.from(content);
      else if (content instanceof Uint8Array) content = Buffer.from(content);
      else if (!Buffer.isBuffer(content)) continue;

      converted.push({
        name:
          attachment.filename ||
          attachment.name ||
          path.basename(attachment.path || "attachment"),
        content: content.toString("base64"),
      });
    } catch (err) {
      console.error("[mailer] Brevo attachment skipped:", err?.message);
    }
  }
  return converted;
}

async function sendViaBrevo({ email, subject, html, attachments }) {
  const apiKey = brevoApiKey();
  if (!apiKey) throw new Error("BREVO_API_KEY is not configured");

  const payload = {
    sender: senderIdentity(),
    to: [{ email }],
    subject,
    htmlContent: html,
  };
  const brevoAttachments = await toBrevoAttachments(attachments);
  if (brevoAttachments.length) payload.attachment = brevoAttachments;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BREVO_TIMEOUT_MS);
  try {
    const response = await fetch(BREVO_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      // Non-JSON error bodies are still useful in the log below.
    }

    if (!response.ok) {
      const error = new Error(
        `Brevo ${response.status}: ${data?.message ?? data?.code ?? raw ?? response.statusText}`,
      );
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }

    return {
      success: true,
      messageId: data?.messageId ?? data?.messageIds?.[0] ?? null,
      provider: "brevo",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaSmtp({ email, subject, html, attachments }) {
  const info = await transporter.sendMail({
    from: `"${storeConfig.brand.name.en}" <${storeConfig.contact.email.support}>`, // Sender address
    to: email,
    subject,
    html,
    attachments,
  });
  return { success: true, messageId: info.messageId, provider: "smtp" };
}

/**
 * Advanced Email Sender
 * @param {Object} options - Email options
 * @param {string} options.email - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.templateName - Filename of EJS template (e.g., "welcome.ejs")
 * @param {Object} options.variables - Data to inject into the template (e.g., { name: "John" })
 * @param {Array} [options.attachments] - Optional array of attachment objects
 */
const sendEmail = async ({
  email,
  subject,
  templateName,
  variables,
  attachments = [],
  debug = false,
  retry = true, // Whether to retry SMTP on failure
}) => {
  try {
    // 2. Locate the template file
    const templatePath = path.join(__dirname, "../templates", templateName);
    if (debug) {
      console.log(`📄 Rendering template: ${templatePath}`);
      console.log(`🔧 Variables:`, variables);
    }

    // 3. Render the HTML once; both providers send the same body.
    const html = await ejs.renderFile(templatePath, variables);
    if (debug) console.log("📧 Email HTML Success");

    // 4. Primary: Brevo REST API (works where SMTP is blocked).
    if (brevoApiKey()) {
      try {
        const result = await sendViaBrevo({ email, subject, html, attachments });
        console.log(`📩 Email sent via Brevo: ${result.messageId ?? "(no id)"}`);
        return result;
      } catch (error) {
        console.error(
          `❌ Brevo send failed (${error?.status ?? "network"}): ${error?.message}. Falling back to SMTP.`,
        );
      }
    } else if (debug) {
      console.warn("[mailer] BREVO_API_KEY missing — using SMTP only.");
    }

    // 5. Fallback: existing SMTP transport.
    const attempts = retry ? Math.max(1, mailRetryLimit) : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await sendViaSmtp({ email, subject, html, attachments });
        console.log(`📩 Email sent via SMTP: ${result.messageId}`);
        return result;
      } catch (error) {
        console.error(
          `❌ SMTP email error (attempt ${attempt}/${attempts}):`,
          error?.message ?? error,
        );
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      }
    }

    return new Error("Email sending failed");
  } catch (error) {
    console.error("❌ Email Error:", error);
    return new Error("Email sending failed");
  }
};

export { sendViaBrevo, sendViaSmtp };
export default sendEmail;
