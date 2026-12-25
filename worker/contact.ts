const TO = "info@inovaflooring.com";
const FROM = "Inova Website <website@inovaflooring.com>";
const RESEND_URL = "https://api.resend.com/emails";
const MAX_BODY_BYTES = 16 * 1024;

interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface ContactEnv {
  RESEND_API_KEY?: string;
  IP_LIMIT: Limiter;
  TOTAL_LIMIT: Limiter;
}

const fields = {
  firstName: { label: "First name", max: 80, required: true },
  lastName: { label: "Last name", max: 80, required: true },
  email: { label: "Email", max: 254, required: true },
  phone: { label: "Phone", max: 40, required: true },
  projectType: { label: "Project type", max: 80, required: true },
  squareFootage: { label: "Square footage", max: 40, required: false },
  message: { label: "Message", max: 5000, required: true },
} as const;

type Field = keyof typeof fields;
type Lead = Record<Field, string>;

const emailPattern = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

function reply(status: number, body: Record<string, unknown>) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/** Reads the body, giving up as soon as it passes the size limit. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function parseLead(data: Record<string, unknown>): Lead | null {
  const lead = {} as Lead;
  for (const name of Object.keys(fields) as Field[]) {
    const { max, required } = fields[name];
    const raw = data[name] ?? "";
    if (typeof raw !== "string") return null;
    // Only the message may contain line breaks, so nobody can forge other lines of the email.
    const value = (name === "message" ? raw.replace(/[^\P{C}\n\t]/gu, "") : raw.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")).trim();
    if (value.length > max || (required && !value)) return null;
    lead[name] = value;
  }
  return emailPattern.test(lead.email) ? lead : null;
}

async function sendEmail(lead: Lead, apiKey: string): Promise<boolean> {
  const details = (Object.keys(fields) as Field[])
    .filter((name) => name !== "message")
    .map((name) => `${fields[name].label}: ${lead[name] || "-"}`)
    .join("\n");
  // Plain text only: nothing a visitor types can run or render as HTML.
  const body = JSON.stringify({
    from: FROM,
    to: [TO],
    reply_to: lead.email,
    subject: `New estimate request: ${lead.firstName} ${lead.lastName}`,
    text: `New estimate request from inovaflooring.com\n\n${details}\n\nMessage:\n${lead.message}\n`,
  });

  // The same request sent twice gets the same key, so Resend delivers it once.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const key = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(RESEND_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `contact/${key}`,
        },
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const { id } = (await res.json()) as { id?: string };
        if (id) {
          console.log(JSON.stringify({ event: "contact_sent", id }));
          return true;
        }
      } else {
        await res.body?.cancel();
      }
      // Never log the visitor's details.
      console.error(JSON.stringify({ event: "contact_failed", attempt, status: res.status }));
      if (res.status < 500 && res.status !== 429) return false;
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      console.error(JSON.stringify({ event: "contact_failed", attempt, error: name }));
    }
  }
  return false;
}

export async function handleContact(request: Request, env: ContactEnv): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    return reply(403, { error: "forbidden" });
  }
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return reply(415, { error: "unsupported_type" });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.IP_LIMIT.limit({ key: ip })).success) return reply(429, { error: "too_many_requests" });

  const text = await readBody(request);
  if (text === null) return reply(413, { error: "too_large" });

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return reply(400, { error: "invalid" });
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return reply(400, { error: "invalid" });

  // Hidden field that people never see. It fails visibly, so a real customer is never told it was sent.
  if ((data as Record<string, unknown>).contactRef) return reply(400, { error: "invalid" });

  const lead = parseLead(data as Record<string, unknown>);
  if (!lead) return reply(400, { error: "invalid" });

  if (!env.RESEND_API_KEY) {
    console.error(JSON.stringify({ event: "contact_failed", error: "missing_api_key" }));
    return reply(503, { error: "unavailable" });
  }
  if (!(await env.TOTAL_LIMIT.limit({ key: "all" })).success) return reply(429, { error: "too_many_requests" });

  return (await sendEmail(lead, env.RESEND_API_KEY)) ? reply(200, { ok: true }) : reply(502, { error: "send_failed" });
}
