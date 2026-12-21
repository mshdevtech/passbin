// "Report a problem": POST /api/report stores a short bug report for the operator to read
// (Workers KV in production, a JSON-lines file in local dev). No account, no database.
//
// Privacy: a report holds only what the person typed, an optional contact they chose to give,
// and, if they left "Include technical details" on, a few non-identifying facts (app version,
// browser, screen width, number of devices). Never a room id, device name, file or IP address.
// The IP is only used, hashed with a daily salt, as a short-lived rate-limit key.
//
//   POST /api/report   { message, contact?, diag? } -> { ok: true } | 400 | 413 | 429 | 503
import { REPORT_MAX_CONTACT, REPORT_MAX_MESSAGE } from "@passbin/protocol";

/** Where reports and rate-limit counters live. KV in production, a file + memory in dev. */
export interface ReportStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export type ReportOptions = { allowOrigin?: string };

const MAX_BODY = 8 * 1024;
const MAX_DIAG = 1024;
const RATE_WINDOW_S = 3600;
const RATE_MAX = 5; // reports per hour per client
const KEEP_S = 180 * 24 * 3600; // reports are kept 180 days
const DIAG_KEYS = new Set(["version", "browser", "os", "screen", "lang", "devices", "e2e", "cloud", "touch"]);

export async function handleReport(req: Request, store: ReportStore | null, clientIp: string, opts: ReportOptions = {}): Promise<Response> {
  const headers = {
    "content-type": "application/json",
    "cache-control": "no-store",
    "access-control-allow-origin": opts.allowOrigin ?? "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  };
  const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { error: "method not allowed" });
  if (!store) return reply(503, { error: "reports are not set up on this server" });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return reply(413, { error: "too large" });

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return reply(400, { error: "bad body" });
  }
  if (raw.length > MAX_BODY) return reply(413, { error: "too large" });
  let body: { message?: unknown; contact?: unknown; diag?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { error: "bad json" });
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (message.length < 3 || message.length > REPORT_MAX_MESSAGE) return reply(400, { error: "message must be 3 to 2000 characters" });
  const contact = typeof body.contact === "string" ? body.contact.trim() : "";
  if (contact.length > REPORT_MAX_CONTACT) return reply(400, { error: "contact is too long" });
  const diag = cleanDiag(body.diag);

  // Rate limit per client: approximate (KV is eventually consistent), enough to stop a flood.
  const day = new Date().toISOString().slice(0, 10);
  const rlKey = `rl:${await sha256(`passbin-report|${day}|${clientIp}`)}`;
  const count = Number((await store.get(rlKey)) ?? 0);
  if (count >= RATE_MAX) return reply(429, { error: "too many reports, try again later" });
  await store.put(rlKey, String(count + 1), RATE_WINDOW_S);

  // Keys sort by time, so the dashboard lists them oldest first.
  const at = new Date().toISOString();
  const key = `report:${at}:${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36)}`;
  await store.put(key, JSON.stringify({ at, message, ...(contact ? { contact } : {}), ...(diag ? { diag } : {}) }), KEEP_S);
  return reply(200, { ok: true });
}

/** Only known keys with short string / number / boolean values. */
function cleanDiag(d: unknown): Record<string, string | number | boolean> | null {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(d)) {
    if (!DIAG_KEYS.has(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  if (!Object.keys(out).length || JSON.stringify(out).length > MAX_DIAG) return null;
  return out;
}

async function sha256(text: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
