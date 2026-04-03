import PostalMime from "postal-mime";

function resolveConfig(env) {
  const configuredUrl = env.WEBHOOK_URL?.trim();
  const secret = env.WEBHOOK_SECRET?.trim();

  if (!configuredUrl) {
    throw new Error("[Worker] Missing WEBHOOK_URL");
  }

  if (!secret) {
    throw new Error("[Worker] Missing WEBHOOK_SECRET");
  }

  const webhookUrl = new URL(configuredUrl);
  if (webhookUrl.pathname === "/") {
    webhookUrl.pathname = "/api/webhook/email";
  }

  return {
    secret,
    webhookUrl: webhookUrl.toString(),
    webhookHost: webhookUrl.host,
  };
}

async function signPayload(payload, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload)
  );

  return (
    "sha256=" +
    Array.from(new Uint8Array(signatureBuffer))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  );
}

function buildPayload(message, email) {
  const headers = {};

  try {
    for (const [key, value] of message.headers.entries()) {
      headers[key.toLowerCase()] = value;
    }
  } catch {
    // Cloudflare may not always expose enumerable headers.
  }

  return JSON.stringify({
    from: {
      address: email.from?.address ?? message.from,
      name: email.from?.name ?? null,
    },
    to: message.to,
    subject: email.subject ?? "(no subject)",
    text: email.text ?? null,
    html: email.html ?? null,
    headers,
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export default {
  async email(message, env) {
    const config = resolveConfig(env);
    const rawBuffer = await new Response(message.raw).arrayBuffer();
    const email = await new PostalMime().parse(rawBuffer);
    const payload = buildPayload(message, email);
    const signature = await signPayload(payload, config.secret);

    const response = await fetch(config.webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payload,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `[Worker] Webhook failed ${response.status} ${response.statusText}: ${body.slice(0, 500)}`
      );
    }

    console.log(
      `[Worker] Delivered ${message.from} -> ${message.to} via ${config.webhookHost}`
    );
  },

  async fetch(request, env) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET" },
      });
    }

    try {
      const config = resolveConfig(env);

      return json({
        ok: true,
        service: "m2u-email-worker",
        webhookHost: config.webhookHost,
        webhookUrl: config.webhookUrl,
        secretConfigured: true,
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      return json(
        {
          ok: false,
          service: "m2u-email-worker",
          error: error instanceof Error ? error.message : "Unknown worker error",
          checkedAt: new Date().toISOString(),
        },
        500
      );
    }
  },
};
