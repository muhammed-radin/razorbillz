import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

/* Make the SMTP fallback fail fast without touching the network. The
 * transporter is built once at import time, so these must be set first. */
process.env.SMTP_HOST = "127.0.0.1";
process.env.SMTP_PORT = "1";
process.env.EMAIL_PASS = "test";
process.env.SMTP_CONNECTION_TIMEOUT = "1500";
process.env.SMTP_GREETING_TIMEOUT = "1500";
process.env.SMTP_SOCKET_TIMEOUT = "1500";

const email = {
  email: "user@example.com",
  subject: "Verify your email",
  templateName: "verification.ejs",
  variables: {
    appName: "Razorbillz",
    verificationType: "link",
    verificationUrl: "https://example.com/verify",
    expiryMinutes: 15,
    name: "Test User",
  },
};

describe("mailer", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.BREVO_API_KEY;
  const { default: sendEmail } = await import("../utils/mailer.js");

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalKey;
  });

  it("sends through the Brevo REST API with rendered HTML", async () => {
    process.env.BREVO_API_KEY = "test-brevo-key";
    let request;
    globalThis.fetch = async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({ messageId: "brevo-msg-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await sendEmail(email);

    assert.equal(result.success, true);
    assert.equal(result.provider, "brevo");
    assert.equal(result.messageId, "brevo-msg-1");
    assert.equal(request.url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(request.init.method, "POST");
    assert.equal(request.init.headers["api-key"], "test-brevo-key");

    const body = JSON.parse(request.init.body);
    assert.deepEqual(body.to, [{ email: "user@example.com" }]);
    assert.equal(body.sender.email, "support.razorbillz@gmail.com");
    assert.equal(body.subject, "Verify your email");
    assert.match(body.htmlContent, /Verify your email/);
  });

  it("falls back to SMTP when Brevo is rate-limited", async () => {
    process.env.BREVO_API_KEY = "test-brevo-key";
    let brevoCalls = 0;
    globalThis.fetch = async () => {
      brevoCalls += 1;
      return new Response(JSON.stringify({ message: "rate limit" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await sendEmail({ ...email, retry: false });

    assert.equal(brevoCalls, 1);
    // SMTP is unreachable in this test, so the final error response shape
    // is preserved (returned, not thrown).
    assert.ok(result instanceof Error);
    assert.equal(result.message, "Email sending failed");
  });

  it("uses SMTP directly when no Brevo key is configured", async () => {
    delete process.env.BREVO_API_KEY;
    let brevoCalls = 0;
    globalThis.fetch = async () => {
      brevoCalls += 1;
      return new Response("{}", { status: 200 });
    };

    const result = await sendEmail({ ...email, retry: false });

    assert.equal(brevoCalls, 0);
    assert.ok(result instanceof Error);
  });
});
