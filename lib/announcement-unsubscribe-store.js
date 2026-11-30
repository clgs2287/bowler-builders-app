import { Client } from "pg";

export function getUnsubscribeDatabaseConfig(env = process.env) {
  const ref = env.ANNOUNCEMENT_UNSUBSCRIBE_DB_PROJECT_REF;
  const host = env.ANNOUNCEMENT_UNSUBSCRIBE_DB_POOLER_HOST;
  const password = env.ANNOUNCEMENT_UNSUBSCRIBE_DB_PASSWORD;
  const ca = env.ANNOUNCEMENT_UNSUBSCRIBE_DB_CA;
  if (!ref || !/^[a-z0-9]{20}$/.test(ref) ||
      !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(host || "") ||
      !password || !ca?.includes("-----BEGIN CERTIFICATE-----")) return null;
  if (env.SUPABASE_URL && env.VITE_SUPABASE_URL &&
      env.SUPABASE_URL.replace(/\/$/, "") !== env.VITE_SUPABASE_URL.replace(/\/$/, "")) return null;
  const url = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
  if (url !== "https://" + ref + ".supabase.co") return null;

  if (env.VERCEL_ENV === "production") {
    if (ref !== env.BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF) return null;
  } else if (env.VERCEL_ENV === "preview") {
    const productionRef = env.BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF;
    if (!/^[a-z0-9]{20}$/.test(productionRef || "") ||
        ref !== env.ANNOUNCEMENT_UNSUBSCRIBE_PREVIEW_PROJECT_REF || ref === productionRef) return null;
  } else {
    return null;
  }

  return {
    host,
    port: 6543,
    user: "bb_announcement_unsubscribe_writer." + ref,
    password,
    database: "postgres",
    ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 4000,
    query_timeout: 4000,
  };
}

export async function writeAnnouncementUnsubscribe(email, config) {
  const client = new Client(config);
  try {
    await client.connect();
    // An unnamed parameterized query is compatible with the transaction pooler.
    await client.query("select announcement_unsubscribe.write_suppression($1::text)", [email]);
  } finally {
    await client.end();
  }
}
