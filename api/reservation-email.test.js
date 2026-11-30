import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { handleReservationEmail } from "./send-reservation-email.js";
import { createReservationEmailStore, getReservationAuthKey, getReservationEmailDatabaseConfig } from "../lib/reservation-email-store.js";

const token = "a".repeat(64);
const admin = "11223344-5566-7788-aabb-ccddeeff0011";
const projectRef = "syntheticproject0000";
const server = "https://" + projectRef + ".supabase.co";
const initial = { mode: "initial", reservationId: "test-booking", token };
const resend = { mode: "resend", reservationId: "test-booking" };
const adminHeaders = { authorization: "Bearer admin-session" };
const environment = {
  VERCEL_ENV: "production",
  EMAIL_DELIVERY_ENABLED: "true",
  ANNOUNCEMENT_EMAIL_DELIVERY_ENABLED: "false",
  BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF: projectRef,
  SUPABASE_URL: server,
  VITE_SUPABASE_URL: server,
  VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic",
  RESERVATION_EMAIL_DB_PROJECT_REF: projectRef,
  RESERVATION_EMAIL_DB_POOLER_HOST: "aws-1-us-east-1.pooler.supabase.com",
  RESERVATION_EMAIL_DB_PASSWORD: "synthetic-password",
  RESERVATION_EMAIL_DB_CA: "-----BEGIN CERTIFICATE-----",
  RESERVATION_NOTIFICATION_EMAILS: " Desk@example.invalid, LEAD@example.invalid, invalid ",
  MAILJET_API_KEY: "fake-key",
  MAILJET_SECRET_KEY: "fake-secret",
  RESEND_API_KEY: "",
};

async function exercise(t, opts = {}) {
  const dbCalls = [];
  const sends = [];
  const outcomes = [];
  const previousFetch = globalThis.fetch;
  const previousEnv = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment, opts.env);
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const booked = {
    name: "Lead",
    status: opts.status || "Registered",
    confirmationNumber: 42,
    email: opts.email || "lead@example.invalid",
    phone: "555-0100",
    members: Array.from({ length: opts.teamSize || 1 }, (_, index) => ({ name: ["Lead", "Partner", "Third Bowler"][index] })),
  };
  const claims = (args) => {
    if (args.p_actor === admin && !opts.authorized) return { state: "denied" };
    if (!args.p_actor && (args.p_token !== token || args.p_reservation_id !== initial.reservationId || opts.expired)) {
      return { state: "denied" };
    }
    if (!args.p_actor && outcomes.length) return { state: "existing", entrant: "accepted", copy: "accepted" };
    if (args.p_actor && opts.uncertain && !args.p_confirm_uncertain) return { state: "uncertain" };
    return {
      state: "claimed",
      attemptId: "test-attempt",
      entrant: opts.entrant || "pending",
      copy: opts.copy || "pending",
      reservation: booked,
      tournament: { name: "Saved Tournament", center: "Saved Center", date: "2030-01-01" },
      copyRecipients: opts.copies || "Desk@example.invalid, director@example.invalid",
    };
  };

  const connections = [];
  class TestClient {
    constructor(config) {
      this.config = config;
      connections.push(this);
    }

    async connect() {
      if (opts.connectError) throw new Error("Synthetic connection error");
    }

    async query(sql, parameters) {
      if (sql === "select public.claim_reservation_email($1::text, $2::text, $3::uuid, $4::boolean) as claim") {
        const args = {
          p_reservation_id: parameters[0],
          p_token: parameters[1],
          p_actor: parameters[2],
          p_confirm_uncertain: parameters[3],
        };
        dbCalls.push({ path: "claim_reservation_email", args });
        if (opts.claimError) throw new Error("Synthetic claim timeout");
        return { rows: [{ claim: (opts.claim || claims)(args) }] };
      }
      assert.equal(sql, "select public.finish_reservation_email($1::uuid, $2::text, $3::text)");
      const args = { p_attempt_id: parameters[0], p_delivery: parameters[1], p_result: parameters[2] };
      dbCalls.push({ path: "finish_reservation_email", args });
      if (opts.finishError === args.p_delivery) throw new Error("Synthetic completion timeout");
      outcomes.push(args);
      return { rows: [] };
    }

    async end() {
      this.closed = true;
    }
  }

  globalThis.fetch = async (address, options) => {
    const url = new URL(address);
    if (url.href === server + "/auth/v1/user") {
      dbCalls.push({ path: url.pathname, headers: options.headers });
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.apikey, environment.VITE_SUPABASE_PUBLISHABLE_KEY);
      return options.headers.Authorization === adminHeaders.authorization
        ? Response.json({ id: admin }) : Response.json({}, { status: 401 });
    }
    if (url.origin === "https://api.mailjet.com") {
      const message = JSON.parse(options.body).Messages[0];
      sends.push(message);
      return opts.provider?.(message, options) || Response.json({ Messages: [{ Status: "success" }] });
    }
    throw new Error("Unmocked network request: " + address);
  };

  const send = async (body = initial, headers = {}) => {
    const result = {};
    await handleReservationEmail({ method: "POST", headers, body }, {
      setHeader() {},
      status(code) { result.status = code; return this; },
      json(data) { result.data = data; },
    }, (config) => createReservationEmailStore(config, TestClient));
    return result;
  };
  return { send, booked, dbCalls, sends, outcomes, connections };
}

for (const teamSize of [1, 2, 3]) {
  for (const status of ["Registered", "Waitlisted"]) {
    test("confirms saved " + status.toLowerCase() + " reservation for " + teamSize, async (t) => {
      const { send, sends, outcomes } = await exercise(t, { teamSize, status });
      assert.deepEqual(await send(), { status: 200, data: { sent: true, entrantAccepted: true } });
      assert.deepEqual(sends[0].To, [{ Email: "lead@example.invalid" }]);
      assert.match(sends[0].Subject, new RegExp("#42 " + status + " - Saved Tournament"));
      assert.match(sends[0].HTMLPart, /Saved Center/);
      assert.equal(sends[0].HTMLPart.includes("Partner"), teamSize > 1);
      assert.equal(sends[0].HTMLPart.includes("Third Bowler"), teamSize > 2);
      assert.deepEqual(sends[1].To, [{ Email: "desk@example.invalid" }, { Email: "director@example.invalid" }]);
      assert.deepEqual(outcomes.map((row) => row.p_result), ["accepted", "accepted"]);
      await send();
      assert.equal(sends.length, 2);
    });
  }
}

test("invalid, wrong, or expired handoffs and caller-supplied content reach no provider", async (t) => {
  const { send, dbCalls, sends } = await exercise(t, { expired: true });
  for (const input of [
    { mode: "initial", reservationId: "test-booking" },
    { ...initial, notificationEmails: "extra@example.invalid" },
    { ...initial, reservation: { email: "extra@example.invalid" } },
    { ...initial, tournament: { name: "Untrusted" } },
    { ...resend, email: "extra@example.invalid" },
  ]) assert.equal((await send(input)).status, 400);
  assert.equal(dbCalls.length, 0);
  for (const input of [initial, { ...initial, token: "c".repeat(64) }, { ...initial, reservationId: "wrong" }]) {
    assert.equal((await send(input)).status, 403);
  }
  assert.equal(sends.length, 0);
});

test("resend rejects missing and invalid sessions and users without an admin role", async (t) => {
  const { send, dbCalls, sends } = await exercise(t);
  assert.equal((await send(resend)).status, 401);
  assert.equal(dbCalls.length, 0);
  assert.equal((await send(resend, { authorization: "Bearer invalid-session" })).status, 401);
  assert.equal((await send(resend, adminHeaders)).status, 403);
  assert.equal(dbCalls.at(-1).args.p_actor, admin);
  assert.equal(dbCalls.at(-1).args.p_token, null);
  assert.equal(sends.length, 0);
});

test("authorized staff can resend a historical booking with no public handoff", async (t) => {
  const { send, sends, dbCalls } = await exercise(t, { authorized: true, expired: true, teamSize: 2 });
  assert.equal((await send(resend, adminHeaders)).status, 200);
  assert.equal(sends.length, 2);
  assert.equal(dbCalls.filter((call) => /unsubscribe|suppress/.test(call.path)).length, 0);
});

test("a concurrent initial caller with an existing in-flight claim never reaches the provider", async (t) => {
  let claimed = false;
  const { send, sends } = await exercise(t, {
    claim: () => {
      if (claimed) return { state: "existing", entrant: "pending", copy: "pending" };
      claimed = true;
      return {
        state: "claimed", attemptId: "once", entrant: "pending", copy: "pending",
        reservation: { email: "lead@example.invalid", status: "Registered" },
        tournament: { name: "Saved Tournament" },
      };
    },
  });
  const replies = await Promise.all([send(), send()]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409]);
  assert.equal(sends.length, 2);
});

for (const rejectedDelivery of ["entrant", "copy"]) {
  test("tracks partial rejection of " + rejectedDelivery + " independently of the saved booking", async (t) => {
    const { send, dbCalls, booked, outcomes } = await exercise(t, {
      provider: ({ Subject }) => (Subject.startsWith("Copy:") === (rejectedDelivery === "copy"))
        ? Response.json({}, { status: 400 }) : null,
    });
    const before = structuredClone(booked);
    assert.equal((await send()).status, 502);
    assert.deepEqual(booked, before);
    assert.equal(dbCalls.every((call) => /claim_reservation_email|finish_reservation_email/.test(call.path)), true);
    assert.equal(outcomes.find((attempt) => attempt.p_delivery === rejectedDelivery).p_result, "rejected");
    assert.equal(outcomes.find((attempt) => attempt.p_delivery !== rejectedDelivery).p_result, "accepted");
  });
}

test("staff retry sends only the unfinished copy after an entrant acceptance", async (t) => {
  const { send, sends } = await exercise(t, { authorized: true, entrant: "skipped" });
  const response = await send(resend, adminHeaders);
  assert.equal(response.data.entrantAccepted, false);
  assert.equal(sends.length, 1);
  assert.match(sends[0].Subject, /^Copy:/);
});

test("provider timeout is ambiguous and staff must acknowledge it before an intentional resend", async (t) => {
  const { send, sends, outcomes } = await exercise(t, {
    authorized: true,
    uncertain: true,
    provider: ({ Subject }, { signal }) => {
      assert.equal(signal instanceof AbortSignal, true);
      if (!Subject.startsWith("Copy:")) throw new DOMException("synthetic timeout", "TimeoutError");
    },
  });
  assert.equal((await send()).status, 409);
  assert.equal(outcomes.find((attempt) => attempt.p_delivery === "entrant").p_result, "unknown");
  assert.equal(outcomes.find((attempt) => attempt.p_delivery === "copy").p_result, "accepted");
  assert.equal((await send(resend, adminHeaders)).data.code, "PREVIOUS_DELIVERY_UNCERTAIN");
  assert.equal(sends.length, 2);
  await send({ ...resend, confirmUncertain: true }, adminHeaders);
  assert.equal(sends.length, 4);
});

test("a result tracking outage is reported as uncertain after provider acceptance", async (t) => {
  const { send, sends, outcomes } = await exercise(t, { finishError: "entrant" });
  assert.equal((await send()).status, 409);
  assert.equal(sends.length, 2);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].p_delivery, "copy");
});

test("several saved addresses in a single contact field cannot become a mailing list", async (t) => {
  const { send, sends, outcomes } = await exercise(t, { email: "one@example.invalid,two@example.invalid" });
  assert.equal((await send()).status, 502);
  assert.equal(sends.length, 0);
  assert.equal(outcomes.find((row) => row.p_delivery === "entrant").p_result, "rejected");
});

for (const state of ["limited", "cooldown"]) {
  test("rate-limited or cooldown claims reach no provider: " + state, async (t) => {
    const { send, sends } = await exercise(t, { claim: () => ({ state }) });
    assert.equal((await send()).status, 429);
    assert.equal(sends.length, 0);
  });
}

for (const env of [
  { VERCEL_ENV: "preview" },
  { VERCEL_ENV: "development" },
  { EMAIL_DELIVERY_ENABLED: "false" },
  { SUPABASE_URL: "https://wrong.supabase.co", VITE_SUPABASE_URL: server },
]) {
  test("email fails closed for " + JSON.stringify(env), async (t) => {
    const { send, sends, dbCalls } = await exercise(t, { env });
    assert.equal((await send()).data.blocked, true);
    assert.equal(sends.length, 0);
    assert.equal(dbCalls.length, 0);
  });
}

test("the public flow removes the token before storing reservation state and renders email failure after save", async () => {
  const app = await readFile(new URL("../src/App.jsx", import.meta.url), "utf8");
  const booking = app.indexOf("await Promise.resolve(onReservationSubmit(newReservation))");
  const tokenSplit = app.indexOf("const { emailHandoff: handoff, ...booking }");
  const localSaved = app.indexOf("savedReservation = { ...newReservation, ...booking }", booking);
  const dispatch = app.indexOf('mode: "initial", ...emailHandoff', localSaved);
  const notice = app.indexOf('emailNotice = "Reservation saved. "', dispatch);
  assert.ok(tokenSplit > 0 && tokenSplit < booking && booking < localSaved && localSaved < dispatch && dispatch < notice);
});

test("worker configuration pins the tenant, role, pooler mode and verified TLS", () => {
  const config = getReservationEmailDatabaseConfig(environment);
  assert.equal(config.origin, server);
  assert.deepEqual(config.connection, {
    host: environment.RESERVATION_EMAIL_DB_POOLER_HOST,
    port: 6543,
    user: "bb_reservation_email_worker." + projectRef,
    password: environment.RESERVATION_EMAIL_DB_PASSWORD,
    database: "postgres",
    ssl: { ca: environment.RESERVATION_EMAIL_DB_CA, rejectUnauthorized: true },
    connectionTimeoutMillis: 4000,
    query_timeout: 5000,
  });
});

test("only publishable or legacy anon API keys are used to verify user sessions", () => {
  const legacyKey = (role) => "header." + Buffer.from(JSON.stringify({ role })).toString("base64url") + ".signature";
  assert.equal(getReservationAuthKey(environment), environment.VITE_SUPABASE_PUBLISHABLE_KEY);
  assert.equal(getReservationAuthKey({ SUPABASE_ANON_KEY: legacyKey("anon") }), legacyKey("anon"));
  assert.equal(getReservationAuthKey({ SUPABASE_ANON_KEY: legacyKey("service_role") }), null);
  assert.equal(getReservationAuthKey({ SUPABASE_PUBLISHABLE_KEY: "sb_secret_synthetic" }), null);
});

for (const env of [
  { RESERVATION_EMAIL_DB_PASSWORD: "" },
  { RESERVATION_EMAIL_DB_CA: "" },
  { RESERVATION_EMAIL_DB_POOLER_HOST: "aws-1-us-east-1.pooler.supabase.com.example.invalid" },
  { RESERVATION_EMAIL_DB_PROJECT_REF: "otherproject00000000" },
  { VITE_SUPABASE_URL: "https://wrong.supabase.co" },
  { SUPABASE_URL: "http://" + projectRef + ".supabase.co" },
]) {
  test("bad worker configuration fails before connecting: " + Object.keys(env)[0], async (t) => {
    const { send, connections, sends } = await exercise(t, { env });
    assert.equal((await send()).status, 503);
    assert.equal(connections.length, 0);
    assert.equal(sends.length, 0);
  });
}

test("a broad Auth API key cannot authorize a resend", async (t) => {
  const { send, connections, dbCalls, sends } = await exercise(t, {
    env: { VITE_SUPABASE_PUBLISHABLE_KEY: "sb_secret_synthetic" },
  });
  assert.equal((await send(resend, adminHeaders)).status, 503);
  assert.equal(connections.length, 0);
  assert.equal(dbCalls.length, 0);
  assert.equal(sends.length, 0);
});

for (const failure of ["connectError", "claimError"]) {
  test("a worker failure makes no provider calls or automatic retry: " + failure, async (t) => {
    const { send, connections, booked, sends } = await exercise(t, { [failure]: true });
    const before = structuredClone(booked);
    assert.deepEqual(await send(), {
      status: 503,
      data: { error: "Confirmation email is unavailable. The reservation was not changed." },
    });
    assert.equal(connections.length, 1);
    assert.equal(connections[0].closed, true);
    assert.deepEqual(booked, before);
    assert.equal(sends.length, 0);
  });
}

test("a rejected handoff is bound as data and closes the claim connection", async (t) => {
  const { send, connections, dbCalls, sends } = await exercise(t);
  const reservationId = "invalid'); select 1; --";
  assert.equal((await send({ ...initial, reservationId })).status, 403);
  assert.equal(dbCalls[0].args.p_reservation_id, reservationId);
  assert.equal(connections[0].closed, true);
  assert.equal(sends.length, 0);
});
