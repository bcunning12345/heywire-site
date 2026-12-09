// Quote intake endpoint: POST /api/quote (multipart/form-data from the Say HEY form).
// Verifies the Cloudflare Turnstile token, validates the fields, re-derives the service
// area from the ZIP, and emails the request (with any attached plans) to the quote inbox
// through the Resend HTTPS API. No dependencies.
//
// Environment (set on the host, never in the repo):
//   TURNSTILE_SECRET_KEY  required. Secret for the "HEYwire site" Turnstile widget.
//   RESEND_API_KEY        required. Resend key allowed to send from getheywire.com.
//   QUOTE_TO              optional. Where requests go. Default: site.email.
//   MAIL_FROM             optional. Default: "HEYwire website <website@getheywire.com>".
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024; // total across attachments, matches quote.js
const MAX_BODY_BYTES = MAX_FILE_BYTES + 2 * 1024 * 1024; // files plus fields and multipart framing
const ALLOWED_EXT = new Set(["pdf", "png", "jpg", "jpeg", "heic", "webp", "dwg", "dxf", "vsdx", "zip"]);
const ALLOWED_HOSTS = new Set(["getheywire.com", "www.getheywire.com", "localhost", "127.0.0.1"]);

// Per-IP limit: a real customer sends one or two; a script sends hundreds.
const RATE_MAX = 10;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();

// Site content (service names, property types, service areas). Copied into the image by the Dockerfile.
const site = (() => {
  const file = resolve("src/_data/site.json");
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  } catch {
    return {};
  }
})();

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}

// Every refusal is logged with a short reason (no customer details) so a failing form can be diagnosed.
const fail = (res, status, message, reason) => {
  console.error(`quote: refused ${status} ${reason || message}`);
  return json(res, status, { ok: false, message });
};

function clientIp(req) {
  const real = String(req.headers["x-real-ip"] || "").trim();
  if (real) return real;
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
  return false;
}

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { tooLarge: true }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// One line of plain text: no control characters or line breaks, trimmed and capped.
const line = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
// Free text: keeps line breaks, drops other control characters.
const block = (v, max) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function safeFilename(name, index) {
  const base = String(name || "").split(/[\\/]/).pop().replace(/[^\w.\- ()]+/g, "_").replace(/^\.+/, "").slice(-100);
  return base || `attachment-${index + 1}`;
}

// Same rule as site.js: 3-digit ZIP prefix ranges per area.
function areaFor(zip) {
  const prefix = zip.slice(0, 3);
  for (const area of site.serviceAreas || []) {
    if ((area.zipRanges || []).some(([from, to]) => prefix >= from && prefix <= to)) return { status: area.status || "live", name: area.name };
  }
  return { status: "waitlist", name: "" };
}

async function verifyTurnstile(token, ip) {
  const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY, response: token });
  if (ip && ip !== "unknown") body.set("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body, signal: AbortSignal.timeout(10000) });
  const data = await res.json().catch(() => ({}));
  return { ok: Boolean(data && data.success === true), codes: (data && data["error-codes"]) || [] };
}

// Startup check: says in the log whether each key is accepted, without sending anything.
export async function checkQuoteConfig() {
  if (!process.env.TURNSTILE_SECRET_KEY || !process.env.RESEND_API_KEY) {
    console.error(`quote: not configured (TURNSTILE_SECRET_KEY ${process.env.TURNSTILE_SECRET_KEY ? "set" : "MISSING"}, RESEND_API_KEY ${process.env.RESEND_API_KEY ? "set" : "MISSING"})`);
    return;
  }
  try {
    // A made-up token: a good secret answers "invalid-input-response", a bad one "invalid-input-secret".
    const { codes } = await verifyTurnstile("startup-check", "");
    console.log(codes.includes("invalid-input-secret") || codes.includes("missing-input-secret") ? "quote: TURNSTILE_SECRET_KEY was REJECTED by Cloudflare (invalid-input-secret)" : `quote: TURNSTILE_SECRET_KEY accepted (${codes.join(",") || "ok"})`);
  } catch (err) {
    console.error("quote: could not check TURNSTILE_SECRET_KEY:", err && err.message);
  }
  try {
    // Listing domains needs a full-access key; a sending-only key is refused with "restricted_api_key", which still proves the key is real.
    const res = await fetch("https://api.resend.com/domains", { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, signal: AbortSignal.timeout(10000) });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const domains = (data.data || []).map((d) => `${d.name}:${d.status}`).join(", ");
      console.log(`quote: RESEND_API_KEY accepted (full access; domains: ${domains || "none"})`);
    } else if (data && data.name === "restricted_api_key") {
      console.log("quote: RESEND_API_KEY accepted (sending-only key)");
    } else {
      console.error(`quote: RESEND_API_KEY was REJECTED by Resend (${res.status} ${(data && (data.name || data.message)) || ""})`);
    }
  } catch (err) {
    console.error("quote: could not check RESEND_API_KEY:", err && err.message);
  }
}

async function sendEmail({ subject, text, html, replyTo, attachments }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.MAIL_FROM || "HEYwire website <website@getheywire.com>",
      to: (process.env.QUOTE_TO || site.email || "quote@getheywire.com").split(",").map((s) => s.trim()).filter(Boolean),
      reply_to: replyTo,
      subject,
      text,
      html,
      attachments: attachments.length ? attachments : undefined,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const detail = await res.json().then((j) => j.message || "").catch(() => "");
    throw new Error(`Resend ${res.status}${detail ? `: ${detail}` : ""}`);
  }
}

export async function handleQuote(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return fail(res, 405, "Method not allowed.");
  }

  // Only the site's own pages post here.
  const origin = req.headers.origin;
  if (origin) {
    let host = "";
    try { host = new URL(origin).hostname; } catch { /* malformed */ }
    if (!ALLOWED_HOSTS.has(host)) return fail(res, 403, "Forbidden.", `origin ${line(origin, 80)}`);
  }

  const contact = site.email || "quote@getheywire.com";
  if (!process.env.TURNSTILE_SECRET_KEY || !process.env.RESEND_API_KEY) {
    return fail(res, 503, `The quote form is not available right now. Email ${contact} and we will price it by hand.`, "not configured: TURNSTILE_SECRET_KEY or RESEND_API_KEY is not set");
  }

  const type = String(req.headers["content-type"] || "");
  if (!type.toLowerCase().startsWith("multipart/form-data")) return fail(res, 415, "Unsupported request.");
  if (Number(req.headers["content-length"] || 0) > MAX_BODY_BYTES) return fail(res, 413, "Those attachments are over 25 MB. Drop a file or email the big ones.");

  const ip = clientIp(req);
  if (rateLimited(ip)) return fail(res, 429, `That is a lot of requests in a short time. Give it a few minutes, or email ${contact}.`);

  let form;
  try {
    const raw = await readBody(req, MAX_BODY_BYTES);
    form = await new Request("http://localhost/api/quote", { method: "POST", headers: { "content-type": type }, body: raw }).formData();
  } catch (err) {
    if (err && err.tooLarge) return fail(res, 413, "Those attachments are over 25 MB. Drop a file or email the big ones.");
    return fail(res, 400, "That request could not be read. Try again.", `unreadable body: ${err && err.message}`);
  }

  // ---- fields ----
  const name = line(form.get("name"), 120);
  const company = line(form.get("company"), 160);
  const email = line(form.get("email"), 254);
  const phone = line(form.get("phone"), 40);
  const zip = line(form.get("zip"), 10);
  const property = line(form.get("property"), 80);
  const serviceSlug = line(form.get("service"), 80);
  const timing = line(form.get("timing"), 80);
  const notes = block(form.get("notes"), 5000);
  const asbuilt = line(form.get("asbuilt"), 10).toLowerCase();
  const quantity = Number.parseInt(line(form.get("quantity"), 12), 10);

  if (!name) return fail(res, 400, "Add your name so we know who to send the price to.");
  if (!/^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/.test(email)) return fail(res, 400, "That email address does not look right. Check it and try again.");
  if (!/^\d{5}(-\d{4})?$/.test(zip)) return fail(res, 400, "HEYwire quotes US properties only. Enter the property's 5-digit US ZIP code.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000) return fail(res, 400, "Enter how many you need as a number.");

  const service = (site.services || []).find((s) => s.slug === serviceSlug);
  const serviceTitle = service ? service.title : serviceSlug || "Not specified";

  // ---- attachments ----
  const files = form.getAll("files").filter((f) => typeof f === "object" && f !== null && typeof f.arrayBuffer === "function" && f.size > 0);
  if (files.length > MAX_FILES) return fail(res, 400, `Up to ${MAX_FILES} files per HEY. Zip the rest or send them by email.`);
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_FILE_BYTES) return fail(res, 413, "Those attachments are over 25 MB. Drop a file or email the big ones.");
  for (const f of files) {
    const ext = String(f.name || "").split(".").pop().toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return fail(res, 400, `We cannot take .${line(ext, 12) || "that"} files here. Send a PDF, image, DWG, DXF, VSDX, or ZIP.`);
  }

  // ---- human check ----
  const token = line(form.get("cf-turnstile-response"), 4096);
  if (!token) return fail(res, 400, "Finish the quick human check, then Say HEY.");
  try {
    const check = await verifyTurnstile(token, ip);
    if (!check.ok) return fail(res, 403, "The human check did not go through. Try it once more.", `turnstile ${check.codes.join(",") || "failed"}`);
  } catch (err) {
    console.error("quote: Turnstile verification failed to run:", err && err.message);
    return fail(res, 502, `Something went wrong on our end. Email ${contact} and we will price it by hand.`);
  }

  // ---- email ----
  const area = areaFor(zip);
  const areaLabel = area.status === "live" ? area.name : area.status === "soon" ? `${area.name} (crews onboarding)` : "Outside current service areas (waitlist)";
  const tag = area.status === "live" ? "" : area.status === "soon" ? "[SOON] " : "[WAITLIST] ";
  const subject = `${tag}Quote request: ${company || name} · ${quantity} × ${serviceTitle} · ${zip}`;

  const rows = [
    ["Name", name],
    ["Company", company],
    ["Email", email],
    ["Phone", phone],
    ["Property type", property],
    ["Work", serviceTitle],
    ["Count", String(quantity)],
    ["Property ZIP", zip],
    ["Service area", areaLabel],
    ["Timing", timing],
    ["As-built drawings", asbuilt === "yes" || asbuilt === "on" ? "Yes, add them" : "No"],
    ["Attachments", files.length ? files.map((f, i) => safeFilename(f.name, i)).join(", ") : "None"],
  ].filter(([, v]) => v);

  const received = new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }) + " PT";
  const text = `New quote request from getheywire.com\nReceived ${received}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nNotes:\n${notes || "(none)"}\n\nReply to this email to answer ${name} directly.`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1b2e">
<p style="margin:0 0 4px;font-size:18px;font-weight:bold">New quote request</p>
<p style="margin:0 0 16px;color:#6b6a7b">From getheywire.com · received ${esc(received)}</p>
<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#6b6a7b;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0;font-weight:bold">${esc(v)}</td></tr>`).join("")}</table>
<p style="margin:16px 0 4px;color:#6b6a7b">Notes</p>
<p style="margin:0;white-space:pre-wrap">${esc(notes || "(none)")}</p>
<p style="margin:20px 0 0;color:#6b6a7b">Reply to this email to answer ${esc(name)} directly.</p>
</div>`;

  try {
    const attachments = [];
    for (const [i, f] of files.entries()) attachments.push({ filename: safeFilename(f.name, i), content: Buffer.from(await f.arrayBuffer()).toString("base64") });
    await sendEmail({ subject, text, html, replyTo: email, attachments });
  } catch (err) {
    // Keep enough in the log to follow up by hand if the email never left.
    console.error(`quote: email failed (${err && err.message}). Request from ${name} <${email}>, ${zip}, ${quantity} x ${serviceSlug}`);
    return fail(res, 502, `Something went wrong on our end. Email ${contact} and we will price it by hand.`);
  }

  console.log(`quote: sent (${area.status}, ${zip}, ${quantity} x ${serviceSlug}, ${files.length} file${files.length === 1 ? "" : "s"})`);
  return json(res, 200, { ok: true });
}
