import { createReservationEmailStore, getReservationAuthKey, getReservationEmailDatabaseConfig } from "../lib/reservation-email-store.js";
import { getEmailDeliveryPolicy, getReplyToAddress, getSenderAddress, sendEmail, splitEmails } from "./email-provider.js";

const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

const formatStartTime = (time = "") => {
  if (!time) return "";
  const [hourText, minuteText = "00"] = String(time).split(":");
  const hour = Number(hourText);
  if (!Number.isFinite(hour)) return time;
  const suffix = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${minuteText.padStart(2, "0")} ${suffix}`;
};

const getPublicSiteUrl = () =>
  (process.env.PUBLIC_SITE_URL || "https://tournaments.bowlerbuildersproshop.com").replace(/\/$/, "");

const infoRow = (label, value) => `
  <tr>
    <td style="padding:11px 12px;border-bottom:1px solid #dbeafe;color:#475569;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;width:34%">${escapeHtml(label)}</td>
    <td style="padding:11px 12px;border-bottom:1px solid #dbeafe;color:#0f172a;font-size:15px;font-weight:700">${escapeHtml(value || "")}</td>
  </tr>
`;

const reservationHtml = ({ reservation = {}, tournament = {} }) => {
  const confirmationNumber = reservation.registrationNumber || reservation.confirmationNumber || "Pending";
  const status = reservation.status || "Registered";
  const displayName = reservation.nickname || reservation.name || "Bowler";
  const eventDate = tournament.date || reservation.tournamentDate || "";
  const startTime = formatStartTime(tournament.startTime || reservation.tournamentStartTime || "");
  const center = tournament.center || reservation.tournamentCenter || "";
  const address = tournament.address || tournament.location || reservation.tournamentAddress || "";
  const siteUrl = getPublicSiteUrl();
  const logoUrl = `${siteUrl}/favicon.jpeg`;
  const tournamentName = tournament.name || reservation.tournament || "Tournament";
  const statusColor = String(status).toLowerCase().includes("wait") ? "#b45309" : "#047857";

  return `
    <div style="margin:0;padding:0;background:#e2effc;font-family:Arial,sans-serif;color:#0f172a;line-height:1.5">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#e2effc">
        <tr>
          <td align="center" style="padding:24px 12px">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;max-width:680px;background:#ffffff;border:1px solid #bfdbfe">
              <tr>
                <td style="background:#08111f;padding:18px 22px;color:#ffffff">
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
                    <tr>
                      <td style="vertical-align:middle;width:92px">
                        <img src="${logoUrl}" alt="Bowler Builders" width="76" style="display:block;width:76px;height:auto;border:0">
                      </td>
                      <td style="vertical-align:middle">
                        <div style="font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#93c5fd">Bowler Builders</div>
                        <div style="font-size:24px;font-weight:900;line-height:1.15;color:#ffffff">Reservation Confirmation</div>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
              <tr>
                <td style="padding:24px 24px 10px">
                  <div style="font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0f3f86">${escapeHtml(tournamentName)}</div>
                  <h1 style="margin:6px 0 8px;color:#0f172a;font-size:28px;line-height:1.15">Confirmation #${escapeHtml(confirmationNumber)}</h1>
                  <p style="margin:0 0 18px;font-size:16px;color:#334155">Thanks, <strong>${escapeHtml(displayName)}</strong>. Your reservation has been received.</p>
                  <div style="display:inline-block;margin:0 0 20px;padding:8px 13px;background:#eff6ff;border:1px solid #bfdbfe;color:${statusColor};font-size:13px;font-weight:900;text-transform:uppercase;letter-spacing:.06em">${escapeHtml(status)}</div>
                </td>
              </tr>
              <tr>
                <td style="padding:0 24px 22px">
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border-top:1px solid #dbeafe;background:#f8fbff">
                    <tbody>
                      ${infoRow("Tournament", tournamentName)}
                      ${infoRow("Date", eventDate || "TBD")}
                      ${infoRow("Start Time", startTime || "TBD")}
                      ${infoRow("Center", center || "TBD")}
                      ${infoRow("Address", address || "TBD")}
                      ${reservation.members?.length > 1
                        ? reservation.members.map((member, index) => infoRow(`Bowler ${index + 1}`, member.tbd ? "TBD" : `${member.name}${member.nickname ? ` (${member.nickname})` : ""}`)).join("")
                        : infoRow("Name", reservation.name || "") + infoRow("Nickname", reservation.nickname || "")}
                      ${infoRow("Phone", reservation.phone || "")}
                      ${infoRow("Email", reservation.email || "")}
                      ${reservation.note ? infoRow("Note", reservation.note) : ""}
                    </tbody>
                  </table>
                </td>
              </tr>
              <tr>
                <td style="padding:0 24px 24px">
                  <p style="margin:0 0 16px;color:#475569;font-size:14px">If you need to withdraw, please email bowlerbuildersproshop@yahoo.com as soon as possible.</p>
                  <a href="${siteUrl}" style="display:inline-block;background:#0f3f86;color:#ffffff;text-decoration:none;font-weight:900;padding:12px 16px;border:1px solid #0f3f86">View Tournament Hub</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </div>
  `;
};

const hasControlCharacters = (value) => [...value].some((character) => {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127;
});

const validRequest = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.reservationId !== "string" || !body.reservationId.trim() ||
      body.reservationId.length > 240 || hasControlCharacters(body.reservationId)) return false;

  const keys = Object.keys(body);
  if (body.mode === "initial") {
    return keys.length === 3 && typeof body.token === "string" && /^[0-9a-f]{64}$/.test(body.token);
  }
  return body.mode === "resend" &&
    keys.every((key) => ["mode", "reservationId", "confirmUncertain"].includes(key)) &&
    (body.confirmUncertain === undefined || typeof body.confirmUncertain === "boolean");
};

const normalizeRecipients = (value) => [...new Set(splitEmails(value).map((email) => email.toLowerCase()))]
  .filter((email) => email.length <= 254 && !hasControlCharacters(email) && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email));

const reportOutcomes = (response, outcomes) => {
  const states = [outcomes.entrant, outcomes.copy];
  if (states.includes("pending") || states.includes("unknown")) {
    return response.status(409).json({ error: "Email delivery could not be confirmed. Check the previous attempt before resending." });
  }
  if (states.includes("rejected")) {
    return response.status(502).json({ error: states.includes("accepted")
      ? "Only part of the confirmation was accepted for delivery."
      : "The confirmation was not accepted for delivery." });
  }
  if (states.every((state) => state === "skipped")) {
    return response.status(200).json({ sent: false, skipped: true });
  }
  return response.status(200).json({ sent: true, entrantAccepted: outcomes.entrant === "accepted" });
};

const sendDelivery = async (message) => {
  try {
    const result = await sendEmail({ ...message, signal: AbortSignal.timeout(6000) });
    if (result.skipped) return "rejected";
    if ([408, 425].includes(result.response.status) || result.response.status >= 500) return "unknown";
    if (!result.response.ok) return "rejected";
    if (result.provider === "mailjet") {
      // A successful HTTP exchange can still include per-message errors.
      // An incomplete or mixed provider receipt must not be retried automatically.
      return result.result?.Messages?.[0]?.Status === "success" ? "accepted" : "unknown";
    }
    return result.result?.id ? "accepted" : "unknown";
  } catch {
    return "unknown";
  }
};

export async function handleReservationEmail(request, response, createStore = createReservationEmailStore) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ error: "Method not allowed." });
  }

  const body = request.body;
  if (!validRequest(body)) return response.status(400).json({ error: "Invalid confirmation request." });
  const policy = getEmailDeliveryPolicy();
  if (!policy.allowed) {
    return response.status(200).json({ sent: false, blocked: true, skipped: true, reason: policy.reason });
  }

  const database = getReservationEmailDatabaseConfig();
  if (!database) return response.status(503).json({ error: "Confirmation email is unavailable." });
  const authHeader = request.headers?.authorization;

  try {
    let actor = null;
    if (body.mode === "resend") {
      if (typeof authHeader !== "string" || authHeader.length > 4096 || !/^Bearer [A-Za-z0-9._-]+$/.test(authHeader)) {
        return response.status(401).json({ error: "Sign in as an administrator to resend." });
      }
      const authKey = getReservationAuthKey();
      if (!authKey) throw new Error("Administrator verification is unavailable.");
      const userResponse = await fetch(database.origin + "/auth/v1/user", {
        redirect: "error",
        headers: { apikey: authKey, Authorization: authHeader },
        signal: AbortSignal.timeout(5000),
      });
      if ([401, 403].includes(userResponse.status)) {
        return response.status(401).json({ error: "The administrator session could not be verified." });
      }
      if (!userResponse.ok) throw new Error("Administrator verification is unavailable.");
      actor = (await userResponse.json())?.id;
      if (typeof actor !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actor)) return response.status(401).json({ error: "The administrator session could not be verified." });
    }

    const store = createStore(database.connection);
    const claim = await store.claim({
      reservationId: body.reservationId,
      token: body.mode === "initial" ? body.token : null,
      actor,
      confirmUncertain: body.confirmUncertain === true,
    });
    if (claim?.state === "denied") return response.status(403).json({ error: "Confirmation request is not authorized." });
    if (claim?.state === "limited" || claim?.state === "cooldown") {
      return response.status(429).json({ error: "Too many confirmation requests. Try again in a few minutes." });
    }
    if (claim?.state === "uncertain") {
      return response.status(409).json({
        code: "PREVIOUS_DELIVERY_UNCERTAIN",
        error: "The previous delivery may already have been accepted.",
      });
    }
    if (claim?.state === "existing") return reportOutcomes(response, claim);
    if (claim?.state === "already_handled") return response.status(200).json({ sent: false, skipped: true });
    if (claim?.state !== "claimed") throw new Error("Reservation email was not claimed.");

    const { reservation, tournament } = claim;
    const entrant = normalizeRecipients(reservation.email);
    // A saved reservation has a single contact address. A comma must never turn
    // that field into a mailing list.
    const to = entrant.length === 1 && !reservation.email.includes(",") ? entrant : [];
    const copies = (to.length ? normalizeRecipients([process.env.RESERVATION_NOTIFICATION_EMAILS, claim.copyRecipients].filter(Boolean).join(",")) : [])
      .filter((email) => !to.includes(email)).slice(0, 20);
    const number = reservation.confirmationNumber;
    const subject = ("Reservation " + (number ? "#" + number + " " : "") + reservation.status + " - " + tournament.name)
      .replace(/[\r\n]+/g, " ").slice(0, 240);
    const message = {
      from: getSenderAddress(),
      replyTo: getReplyToAddress(),
      html: reservationHtml({ reservation, tournament }),
    };
    const dispatch = async (delivery, recipients, deliverySubject) => {
      if (claim[delivery] !== "pending") return claim[delivery];
      const outcome = recipients.length
        ? await sendDelivery({ ...message, to: recipients, subject: deliverySubject })
        : delivery === "copy" ? "skipped" : "rejected";
      try {
        await store.finish({
          attemptId: claim.attemptId,
          delivery,
          outcome,
        });
        return outcome;
      } catch {
        // Keep the durable claim. A tracking failure never authorizes re-delivery.
        return "unknown";
      }
    };
    const [entrantOutcome, copyOutcome] = await Promise.all([
      dispatch("entrant", to, subject),
      dispatch("copy", copies, "Copy: " + subject),
    ]);
    return reportOutcomes(response, { entrant: entrantOutcome, copy: copyOutcome });
  } catch {
    return response.status(503).json({ error: "Confirmation email is unavailable. The reservation was not changed." });
  }
}

export default function handler(request, response) {
  return handleReservationEmail(request, response);
}
