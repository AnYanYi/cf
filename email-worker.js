/**
 * Cloudflare Email Routing Worker — 使用 postal-mime 解析邮件
 *
 * 部署方式：
 *   cd cloudflare-worker
 *   npm install
 *   npx wrangler deploy
 *
 * Worker 绑定配置（wrangler.toml 或 Cloudflare Dashboard）：
 *   WEBHOOK_URL    — Next.js Webhook 地址，如 https://m2u.io/api/webhook/email
 *   WEBHOOK_SECRET — 与 Next.js 侧一致的 HMAC 签名密钥
 *
 * 支持多域名：在 Cloudflare Email Routing 中将所有绑定域名的
 * "Catch-all" 规则都指向本 Worker 即可。
 */

import PostalMime from "postal-mime";

export default {
  /**
   * @param {EmailMessage} message  Cloudflare 传入的邮件对象
   * @param {Record<string, string>} env  Worker 环境变量
   * @param {ExecutionContext} ctx  执行上下文
   */
  async email(message, env, ctx) {
    // ── 1. 读取原始邮件字节流 ─────────────────────────────────────────────────
    // message.raw 是 ReadableStream<Uint8Array>，用 Response 包装后统一读取
    const rawBuffer = await new Response(message.raw).arrayBuffer();

    // ── 2. 用 postal-mime 解析 ────────────────────────────────────────────────
    // postal-mime 正确处理：
    //   - Base64 / Quoted-Printable 编码
    //   - multipart/mixed、multipart/alternative 嵌套
    //   - 各种字符集（UTF-8、GBK、ISO-8859-1 等）
    //   - 附件（本项目暂只存储文本/HTML，附件元数据忽略）
    const email = await new PostalMime().parse(rawBuffer);

    // ── 3. 收集原始头部（方便调试和扩展） ─────────────────────────────────────
    /** @type {Record<string, string>} */
    const headers = {};
    try {
      for (const [k, v] of message.headers.entries()) {
        headers[k.toLowerCase()] = v;
      }
    } catch {
      // headers 可能不可枚举，忽略
    }

    // ── 4. 构建 Webhook Payload ───────────────────────────────────────────────
    const payload = JSON.stringify({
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

    // ── 5. 计算 HMAC-SHA256 签名 ──────────────────────────────────────────────
    const encoder = new TextEncoder();
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      encoder.encode(env.WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sigBuffer = await crypto.subtle.sign(
      "HMAC",
      cryptoKey,
      encoder.encode(payload)
    );
    const signature =
      "sha256=" +
      Array.from(new Uint8Array(sigBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

    // ── 6. POST 到 Next.js Webhook ────────────────────────────────────────────
    const resp = await fetch(env.WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payload,
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      // 抛出异常让 Cloudflare 自动重试投递
      throw new Error(
        `[Worker] Webhook failed ${resp.status} ${resp.statusText}: ${body}`
      );
    }

    console.log(
      `[Worker] Delivered: ${message.from} → ${message.to} | ${email.subject ?? "(no subject)"}`
    );
  },
};

