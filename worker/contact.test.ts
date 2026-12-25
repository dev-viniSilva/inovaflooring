import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { handleContact, type ContactEnv } from "./contact.ts";

const site = "https://inovaflooring.com";
const lead = {
  firstName: "Ana", lastName: "Souza", email: "ana@example.com", phone: "555-0100",
  projectType: "Hardwood Flooring", squareFootage: "", message: "Hello\nsecond line",
};
const allow = { limit: async () => ({ success: true }) };
const deny = { limit: async () => ({ success: false }) };
const env: ContactEnv = { RESEND_API_KEY: "test-key", IP_LIMIT: allow, TOTAL_LIMIT: allow };

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Sent = { headers: Record<string, string>; body: Record<string, unknown> };
function mockResend(...statuses: number[]) {
  const sent: Sent[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push({ headers: init!.headers as Record<string, string>, body: JSON.parse(init!.body as string) });
    const status = statuses[sent.length - 1] ?? 200;
    return Response.json(status === 200 ? { id: "abc" } : { name: "error" }, { status });
  };
  return sent;
}
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${site}/api/contact`, {
    method: "POST",
    headers: { Origin: site, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("sends a valid request to Inova, with replies going to the customer", async () => {
  const sent = mockResend();
  assert.equal((await handleContact(post(lead), env)).status, 200);
  assert.deepEqual(sent[0].body.to, ["info@inovaflooring.com"]);
  assert.equal(sent[0].body.reply_to, "ana@example.com");
  assert.match(sent[0].body.text as string, /Hello\nsecond line/);
});

test("visitors cannot change recipients or forge lines", async () => {
  const sent = mockResend();
  await handleContact(post({ ...lead, to: "x@evil.com", bcc: "x@evil.com", firstName: "A\r\nBcc: x@evil.com" }), env);
  assert.deepEqual(sent[0].body.to, ["info@inovaflooring.com"]);
  assert.equal("bcc" in sent[0].body, false);
  assert.doesNotMatch(sent[0].body.subject as string, /[\r\n]/);
});

test("rejects bad requests without sending", async () => {
  const sent = mockResend();
  const status = async (r: Request, e = env) => (await handleContact(r, e)).status;
  assert.equal(await status(new Request(`${site}/api/contact`)), 405);
  assert.equal(await status(post(lead, { Origin: "https://evil.com" })), 403);
  assert.equal(await status(post(lead, { "Content-Type": "text/plain" })), 415);
  assert.equal(await status(post("{bad")), 400);
  assert.equal(await status(post([])), 400);
  assert.equal(await status(post("null")), 400);
  assert.equal(await status(post({ ...lead, phone: "" })), 400);
  assert.equal(await status(post({ ...lead, phone: { a: 1 } })), 400);
  assert.equal(await status(post({ ...lead, email: "a@b.com,c@d.com" })), 400);
  assert.equal(await status(post({ ...lead, contactRef: "bot" })), 400);
  assert.equal(await status(post({ ...lead, message: "x".repeat(20_000) })), 413);
  assert.equal(await status(post(lead), { ...env, IP_LIMIT: deny }), 429);
  assert.equal(await status(post(lead), { ...env, TOTAL_LIMIT: deny }), 429);
  assert.equal(await status(post(lead), { ...env, RESEND_API_KEY: undefined }), 503);
  assert.equal(sent.length, 0);
});

test("retries an outage once with the same key, and never claims success on failure", async () => {
  const sent = mockResend(500, 200);
  assert.equal((await handleContact(post(lead), env)).status, 200);
  assert.equal(sent[0].headers["Idempotency-Key"], sent[1].headers["Idempotency-Key"]);
  mockResend(500, 500);
  assert.equal((await handleContact(post(lead), env)).status, 502);
  const refused = mockResend(403);
  assert.equal((await handleContact(post(lead), env)).status, 502);
  assert.equal(refused.length, 1);
});
