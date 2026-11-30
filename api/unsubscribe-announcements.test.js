import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import sendAnnouncement from "./send-announcement-email.js";
import { createUnsubscribeHandler } from "./unsubscribe-announcements.js";
import { createUnsubscribeUrl, getUnsubscribeSigningKey, isValidUnsubscribeToken } from "../lib/announcement-unsubscribe.js";
import { getUnsubscribeDatabaseConfig } from "../lib/announcement-unsubscribe-store.js";

const ref = "syntheticprojectrefx";
const site = "https://tournaments.example.invalid";
const email = "bowler@example.invalid";
const legacyKey = "synthetic-private-legacy-key";
const production = {
  VERCEL_ENV: "production",
  EMAIL_DELIVERY_ENABLED: "true",
  ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED: "true",
  BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF: ref,
  SUPABASE_URL: "https://" + ref + ".supabase.co",
  VITE_SUPABASE_URL: "https://" + ref + ".supabase.co",
  VITE_SUPABASE_PUBLISHABLE_KEY: "synthetic-publishable",
  ANNOUNCEMENT_UNSUBSCRIBE_DB_PROJECT_REF: ref,
  ANNOUNCEMENT_UNSUBSCRIBE_DB_POOLER_HOST: "aws-1-example.pooler.supabase.com",
  ANNOUNCEMENT_UNSUBSCRIBE_DB_PASSWORD: "synthetic-role-password",
  ANNOUNCEMENT_UNSUBSCRIBE_DB_CA: "-----BEGIN CERTIFICATE-----",
  ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY: "12".repeat(32),
  ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_KEY: "",
  ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_UNTIL: "",
  ANNOUNCEMENT_UNSUBSCRIBE_PREVIEW_PROJECT_REF: "",
  PUBLIC_SITE_URL: site,
  MAILJET_API_KEY: "synthetic-mailjet",
  MAILJET_SECRET_KEY: "synthetic-mailjet-secret",
  RESEND_API_KEY: "",
};

function setup(t, env = {}) {
  const prior = Object.fromEntries(Object.keys(production).map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  Object.assign(process.env, production, env);
  globalThis.fetch = async () => { throw new Error("Unexpected request in synthetic test"); };
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function submit(handler, request) {
  const result = { headers: {} };
  await handler(request, {
    setHeader(name, value) { result.headers[name] = value; },
    status(value) { result.status = value; return this; },
    json(value) { result.body = value; },
    send(value) { result.body = value; },
  });
  return result;
}

const validQuery = () => Object.fromEntries(new URL(
  createUnsubscribeUrl(site, email, getUnsubscribeSigningKey(production))
).searchParams);

const form = (body, query) => ({
  method: "POST", query, body, headers: { "content-type": "application/x-www-form-urlencoded" },
});

test("signed GET displays a confirmation, repeated GET writes nothing, and confirmed POST saves only this address", async (t) => {
  setup(t, { ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED: "false" });
  const saved = new Set(["existing@example.invalid"]);
  let calls = 0;
  const handler = createUnsubscribeHandler(async (address, config) => {
    calls++;
    assert.equal(config.user, "bb_announcement_unsubscribe_writer." + ref);
    assert.equal(config.ssl.rejectUnauthorized, true);
    saved.add(address);
  });
  const query = validQuery();
  for (let i = 0; i < 2; i++) {
    const result = await submit(handler, { method: "GET", query });
    assert.equal(result.status, 200);
    assert.match(result.body, /Confirm your unsubscribe/);
    assert.match(result.body, /method="post"/);
    assert.equal(result.headers["Referrer-Policy"], "no-referrer");
    assert.equal(result.headers["Cache-Control"], "no-store");
  }
  assert.equal(calls, 0);
  for (let i = 0; i < 2; i++) {
    const result = await submit(handler, form({ ...query, confirm: "1" }));
    assert.equal(result.status, 200);
    assert.match(result.body, /Reservation confirmations may still be sent/);
  }
  assert.equal(calls, 2);
  assert.deepEqual([...saved], ["existing@example.invalid", email]);
});

test("RFC 8058 one-click form accepts URL-encoded and multipart POST and returns without redirect", async (t) => {
  setup(t, { ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED: "false" });
  const addresses = [];
  const handler = createUnsubscribeHandler(async (address) => addresses.push(address));
  const query = validQuery();
  for (const body of [{ "List-Unsubscribe": "One-Click" }, "List-Unsubscribe=One-Click"]) {
    const result = await submit(handler, form(body, query));
    assert.equal(result.status, 204);
    assert.equal(result.headers.Location, undefined);
  }
  const multipart = new FormData();
  multipart.append("List-Unsubscribe", "One-Click");
  const body = new Response(multipart);
  const result = await submit(handler, {
    method: "POST", query, body: Buffer.from(await body.arrayBuffer()),
    headers: { "content-type": body.headers.get("content-type") },
  });
  assert.equal(result.status, 204);
  assert.deepEqual(addresses, [email, email, email]);
});

test("legacy links require an explicit private key and deadline; public fallback is always denied", (t) => {
  setup(t);
  const now = Date.parse("2030-01-01T00:00:00Z");
  const legacy = { ...production, ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_KEY: legacyKey, ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_UNTIL: "2030-03-01T00:00:00Z" };
  const signature = (key) => createHmac("sha256", key).update(email).digest("hex");
  assert.equal(isValidUnsubscribeToken(email, signature(legacyKey), legacy, now), true);
  assert.equal(isValidUnsubscribeToken(email, signature(legacyKey), legacy, Date.parse(legacy.ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_UNTIL)), false);
  assert.equal(isValidUnsubscribeToken(email, signature(production.MAILJET_SECRET_KEY), production, now), false);
  const oldPublicValue = ["bowler", "builders", "announcements"].join("-");
  assert.equal(isValidUnsubscribeToken(email, signature(oldPublicValue), { ...legacy, ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_KEY: oldPublicValue }, now), false);
});

test("rejects changed recipient, malformed signatures, duplicate form fields, and unsigned POSTs without writing", async (t) => {
  setup(t);
  let calls = 0;
  const handler = createUnsubscribeHandler(async () => calls++);
  const query = validQuery();
  const bad = [
    form({ ...query, email: "another@example.invalid", confirm: "1" }),
    form({ ...query, token: "v1." + "é".repeat(64), confirm: "1" }),
    form({ ...query, token: "v1." + "00".repeat(32), confirm: "1" }),
    form("List-Unsubscribe=One-Click&List-Unsubscribe=One-Click", query),
    form({ ...query }),
    form({ "List-Unsubscribe": "One-Click", email }, query),
    form({ "List-Unsubscribe": "One-Click" }, { email: [email, email], token: query.token }),
  ];
  for (const request of bad) assert.equal((await submit(handler, request)).status, 400);
  assert.equal((await submit(handler, { method: "HEAD", query })).status, 405);
  assert.equal(calls, 0);
});

test("missing signing key, wrong project, and Development do not permit writes", async (t) => {
  setup(t);
  let calls = 0;
  const handler = createUnsubscribeHandler(async () => calls++);
  const request = form({ ...validQuery(), confirm: "1" });
  delete process.env.ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY;
  assert.equal((await submit(handler, request)).status, 503);
  process.env.ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY = production.ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY;
  for (const env of [{ VERCEL_ENV: "development" }, { VERCEL_ENV: "preview" }, { VITE_SUPABASE_URL: "https://different.supabase.co" }]) {
    Object.assign(process.env, production, env);
    assert.equal((await submit(handler, request)).status, 503);
  }
  assert.equal(calls, 0);
});

test("verified Preview writes require an explicit Preview database pin and must exclude the Production pin", () => {
  const preview = { ...production, VERCEL_ENV: "preview", ANNOUNCEMENT_UNSUBSCRIBE_PREVIEW_PROJECT_REF: ref };
  assert.equal(getUnsubscribeDatabaseConfig(preview), null);
  assert.ok(getUnsubscribeDatabaseConfig({ ...preview, BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF: "differentproduction1" }));
});

const announcementRequest = {
  method: "POST", headers: { authorization: "Bearer synthetic-admin" },
  body: { subject: "Fixture announcement", message: "Synthetic only",
    recipients: [{ email }, { email: "already-out@example.invalid" }, { email: "suppressed@example.invalid" }] },
};

test("disabled announcements block audience and test sends before suppression reads or either provider", async (t) => {
  setup(t);
  const testRequest = {
    ...announcementRequest,
    body: { ...announcementRequest.body, testEmail: email, announcementEmailDeliveryEnabled: true },
  };
  const requests = [];
  globalThis.fetch = async (address) => {
    const url = new URL(address);
    requests.push(url.pathname);
    assert.equal(url.origin, production.SUPABASE_URL);
    if (url.pathname === "/auth/v1/user") return Response.json({ id: "synthetic-user" });
    if (url.pathname.endsWith("/my_admin_profile")) return Response.json([{ user_id: "synthetic-user", role: "owner" }]);
    throw new Error("Suppression reads and provider calls are unexpected while announcements are disabled.");
  };
  for (const mailjetKey of [production.MAILJET_API_KEY, ""]) {
    process.env.MAILJET_API_KEY = mailjetKey;
    process.env.RESEND_API_KEY = "synthetic-resend";
    for (const setting of [undefined, "false", "TRUE", " true "]) {
      if (setting === undefined) delete process.env.ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED;
      else process.env.ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED = setting;
      for (const request of [announcementRequest, testRequest]) {
        requests.length = 0;
        const result = await submit(sendAnnouncement, request);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, {
          sent: false, skipped: true, blocked: true,
          reason: "Announcement email delivery is temporarily disabled. No announcement was sent.",
        });
        assert.deepEqual(requests, ["/auth/v1/user", "/rest/v1/rpc/my_admin_profile"]);
      }
    }
  }
});

function mockAnnouncement({ readsFail = false, denied = false } = {}) {
  const messages = [];
  globalThis.fetch = async (address, options) => {
    const url = new URL(address);
    if (url.pathname === "/auth/v1/user") return Response.json({ id: "synthetic-user" }, { status: denied ? 401 : 200 });
    if (url.pathname.endsWith("/my_admin_profile")) return Response.json([{ user_id: "synthetic-user", role: "owner" }]);
    if (url.pathname.endsWith("/announcement_unsubscribes")) return Response.json([{ email: "already-out@example.invalid" }], { status: readsFail ? 503 : 200 });
    if (url.pathname.endsWith("/announcement_suppressed_emails")) return Response.json([{ email: "suppressed@example.invalid" }]);
    if (url.origin === "https://api.mailjet.com") {
      messages.push(JSON.parse(options.body).Messages[0]);
      return Response.json({ Messages: [{ Status: "success" }] });
    }
    if (url.origin === "https://api.resend.com") {
      messages.push(JSON.parse(options.body));
      return Response.json({ id: "synthetic-message" });
    }
    throw new Error("Unexpected provider or database request");
  };
  return messages;
}

for (const provider of ["mailjet", "resend"]) {
  test(provider + " receives one recipient-specific RFC 8058 header pair and suppressions are respected", async (t) => {
    setup(t, provider === "resend" ? { MAILJET_API_KEY: "", RESEND_API_KEY: "synthetic-resend" } : {});
    const messages = mockAnnouncement();
    assert.equal((await submit(sendAnnouncement, announcementRequest)).status, 200);
    assert.equal(messages.length, 1);
    const header = messages[0].Headers || messages[0].headers;
    const url = new URL(header["List-Unsubscribe"].slice(1, -1));
    assert.equal(url.origin, site);
    assert.equal(url.searchParams.get("email"), email);
    assert.match(url.searchParams.get("token"), /^v1\.[0-9a-f]{64}$/);
    assert.equal(header["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.match(messages[0].HTMLPart || messages[0].html, /Unsubscribe from tournament announcement emails/);
  });
}

test("announcement authorization, missing config, unreadable suppressions, and opt-outs block sends", async (t) => {
  setup(t);
  const denied = mockAnnouncement({ denied: true });
  process.env.ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED = "false";
  assert.equal((await submit(sendAnnouncement, announcementRequest)).status, 401);
  assert.equal(denied.length, 0);
  process.env.ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED = "true";
  const messages = mockAnnouncement();
  delete process.env.ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY;
  assert.equal((await submit(sendAnnouncement, announcementRequest)).status, 503);
  Object.assign(process.env, production);
  const testRequest = { ...announcementRequest, body: { ...announcementRequest.body, testEmail: "already-out@example.invalid" } };
  assert.equal((await submit(sendAnnouncement, testRequest)).status, 400);
  assert.equal(messages.length, 0);
  const failed = mockAnnouncement({ readsFail: true });
  assert.equal((await submit(sendAnnouncement, announcementRequest)).status, 500);
  assert.equal(failed.length, 0);
});

test("announcement transport fails closed outside matching Production", async (t) => {
  setup(t);
  const messages = mockAnnouncement();
  for (const env of [{ VERCEL_ENV: "development" }, { VERCEL_ENV: "preview" }, { SUPABASE_URL: "https://incorrect.supabase.co" }, { EMAIL_DELIVERY_ENABLED: "false" }]) {
    Object.assign(process.env, production, env);
    const result = await submit(sendAnnouncement, announcementRequest);
    assert.equal(result.status, 200);
    assert.equal(result.body.blocked, true);
  }
  assert.equal(messages.length, 0);
});
