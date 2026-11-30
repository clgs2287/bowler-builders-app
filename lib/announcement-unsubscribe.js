import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const publicFallbackDigest = "7c82ffd5cca28e9baa7ecc17190ed820f1090fc14b9098fceb3ac508fa1db051";

export function normalizeUnsubscribeEmail(value) {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return email.length <= 254 && !/\p{Cc}/u.test(email) && /^[^\s@,;<>]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(email) ? email : "";
}

export function getUnsubscribeSigningKey(env = process.env) {
  const key = env.ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY;
  return /^[0-9a-f]{64}$/i.test(key || "") ? Buffer.from(key, "hex") : null;
}

const sign = (key, data) => createHmac("sha256", key).update(data).digest();
const versionedData = (email) => "bowler-builders:announcement-unsubscribe:v1\n" + email;

export function createUnsubscribeUrl(origin, email, key) {
  const url = new URL("/api/unsubscribe-announcements", origin);
  url.searchParams.set("email", email);
  url.searchParams.set("token", "v1." + sign(key, versionedData(email)).toString("hex"));
  return url.href;
}

export function isValidUnsubscribeToken(email, token, env = process.env, now = Date.now()) {
  const key = getUnsubscribeSigningKey(env);
  if (!key || !email || typeof token !== "string") return false;
  if (/^v1\.[0-9a-f]{64}$/.test(token)) {
    return timingSafeEqual(sign(key, versionedData(email)), Buffer.from(token.slice(3), "hex"));
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return false;

  // Legacy verification is explicit and expires. Provider credentials never
  // implicitly select a signing key, and the published fallback is forbidden.
  const legacyKey = env.ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_KEY || "";
  const until = env.ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_UNTIL || "";
  if (legacyKey.length < 16 || createHash("sha256").update(legacyKey).digest("hex") === publicFallbackDigest ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(until) || !(now < Date.parse(until))) return false;

  return timingSafeEqual(sign(legacyKey, email), Buffer.from(token, "hex"));
}
