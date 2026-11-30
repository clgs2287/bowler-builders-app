import {
  getUnsubscribeSigningKey,
  isValidUnsubscribeToken,
  normalizeUnsubscribeEmail,
} from "../lib/announcement-unsubscribe.js";
import { getUnsubscribeDatabaseConfig, writeAnnouncementUnsubscribe } from "../lib/announcement-unsubscribe-store.js";

const endpoint = "/api/unsubscribe-announcements";
const help = "Please contact bowlerbuildersproshop@yahoo.com for help unsubscribing."
const maxFormBytes = 4096;
const escapeAttribute = (value) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);

const page = (title, message, form = "") => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <p>${message}</p>
      ${form}
      <p><a href="/">Return to Tournament Hub</a></p>
    </main>
  </body>
</html>`;

const confirmationForm = (email, token) => `<form method="post" action="${endpoint}">
  <input type="hidden" name="email" value="${escapeAttribute(email)}">
  <input type="hidden" name="token" value="${escapeAttribute(token)}">
  <button type="submit" name="confirm" value="1">Unsubscribe from announcements</button>
</form>`;

const uniqueFields = (entries) => {
  const fields = Object.create(null);
  for (const [key, value] of entries) {
    if (typeof value !== "string" || Object.hasOwn(fields, key) ||
        !["email", "token", "confirm", "List-Unsubscribe"].includes(key)) return null;
    fields[key] = value;
  }
  return fields;
};

async function readForm(request) {
  const contentType = request.headers?.["content-type"] || "";
  if (typeof contentType !== "string" || contentType.length > 200) return null;
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (!["application/x-www-form-urlencoded", "multipart/form-data"].includes(type) ||
      Number(request.headers?.["content-length"]) > maxFormBytes) return null;

  let body = request.body;
  if (body && typeof body === "object" && !Buffer.isBuffer(body)) {
    const entries = Object.entries(body);
    if (type !== "application/x-www-form-urlencoded" || entries.length > 3 ||
        entries.some(([key, value]) => typeof value !== "string" || key.length + value.length > maxFormBytes)) return null;
    return uniqueFields(entries);
  }
  if (body === undefined && request[Symbol.asyncIterator]) {
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > maxFormBytes) return null;
      chunks.push(bytes);
    }
    body = Buffer.concat(chunks);
  }
  if ((!Buffer.isBuffer(body) && typeof body !== "string") || Buffer.byteLength(body) > maxFormBytes) return null;
  if (type === "application/x-www-form-urlencoded") return uniqueFields(new URLSearchParams(String(body)));
  return uniqueFields(await new Response(body, { headers: { "Content-Type": contentType } }).formData());
}

export function createUnsubscribeHandler(writeSuppression = writeAnnouncementUnsubscribe) {
  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (request.method !== "GET" && request.method !== "POST") {
      response.setHeader("Allow", "GET, POST");
      return response.status(405).send("Method not allowed");
    }
    const html = (status, title, message, form) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      return response.status(status).send(page(title, message, form));
    };
    const invalid = () => html(400, "Unsubscribe link or request is invalid", help);
    const unavailable = () => html(503, "Unsubscribe is temporarily unavailable", help);
    if (!getUnsubscribeSigningKey()) return unavailable();

    let source = request.query || {};
    let oneClick = false;
    if (request.method === "POST") {
      let form;
      try {
        form = await readForm(request);
      } catch {
        return invalid();
      }
      if (!form) return invalid();
      oneClick = form["List-Unsubscribe"] === "One-Click" && Object.keys(form).length === 1;
      if (!oneClick) {
        if (form.confirm !== "1" || Object.keys(form).length !== 3) return invalid();
        source = form;
      }
    }

    const email = normalizeUnsubscribeEmail(source.email);
    const token = source.token;
    if (!isValidUnsubscribeToken(email, token)) return invalid();
    if (request.method === "GET") {
      return html(200, "Confirm your unsubscribe", "Stop receiving tournament announcement emails.", confirmationForm(email, token));
    }

    const config = getUnsubscribeDatabaseConfig();
    if (!config) return unavailable();
    try {
      await writeSuppression(email, config);
    } catch {
      // Never expose database diagnostics, contact details, or credentials.
      return unavailable();
    }
    if (oneClick) return response.status(204).send("");
    return html(200, "You are unsubscribed", "You will no longer receive tournament announcements. Reservation confirmations may still be sent for entries you submit.");
  };
}

export default createUnsubscribeHandler();
