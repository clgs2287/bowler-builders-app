import { Client } from "pg";

export function getReservationEmailDatabaseConfig(env = process.env) {
  const ref = env.RESERVATION_EMAIL_DB_PROJECT_REF;
  const host = env.RESERVATION_EMAIL_DB_POOLER_HOST;
  const password = env.RESERVATION_EMAIL_DB_PASSWORD;
  const ca = env.RESERVATION_EMAIL_DB_CA;
  if (env.VERCEL_ENV !== "production" || !/^[a-z0-9]{20}$/.test(ref || "") ||
      ref !== env.BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF ||
      !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(host || "") ||
      !password || !ca?.includes("-----BEGIN CERTIFICATE-----")) return null;

  const origin = "https://" + ref + ".supabase.co";
  const urls = [env.SUPABASE_URL, env.VITE_SUPABASE_URL].filter(Boolean);
  if (!urls.length || urls.some((url) => url.replace(/\/$/, "") !== origin)) return null;

  return {
    origin,
    connection: {
      host,
      port: 6543,
      user: "bb_reservation_email_worker." + ref,
      password,
      database: "postgres",
      ssl: { ca, rejectUnauthorized: true },
      connectionTimeoutMillis: 4000,
      query_timeout: 5000,
    },
  };
}

export function getReservationAuthKey(env = process.env) {
  const key = env.VITE_SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || "";
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return key;
  // Supabase also supports legacy anon project API keys. This check only
  // classifies the API credential. Supabase verifies the user bearer token.
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return null;
  try {
    return JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role === "anon" ? key : null;
  } catch {
    return null;
  }
}

export function createReservationEmailStore(connection, DatabaseClient = Client) {
  async function query(sql, parameters) {
    const client = new DatabaseClient(connection);
    try {
      await client.connect();
      // Unnamed, parameterized queries work with Supavisor transaction mode.
      // Never retry a claim or completion after an ambiguous transport failure.
      return await client.query(sql, parameters);
    } finally {
      await client.end();
    }
  }

  return {
    async claim({ reservationId, token, actor, confirmUncertain }) {
      const result = await query(
        "select public.claim_reservation_email($1::text, $2::text, $3::uuid, $4::boolean) as claim",
        [reservationId, token, actor, confirmUncertain],
      );
      return result.rows[0]?.claim;
    },
    async finish({ attemptId, delivery, outcome }) {
      await query("select public.finish_reservation_email($1::uuid, $2::text, $3::text)", [attemptId, delivery, outcome]);
    },
  };
}
