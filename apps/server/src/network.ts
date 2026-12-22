import type { IncomingMessage } from "node:http";

/**
 * Client IP, used only for rate-limiting pairing attempts.
 * Forwarded headers are trusted from loopback (the Vite dev proxy, a local tunnel) and,
 * with TRUST_PROXY=1, from everyone (behind a reverse proxy or CDN in production).
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const isLoopback = (ip = "") => /^(::1|127\.|::ffff:127\.)/.test(ip);

export function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY || isLoopback(req.socket.remoteAddress)) {
    const fly = req.headers["fly-client-ip"];
    if (typeof fly === "string" && fly) return fly.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) return xff.split(",")[0]!.trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

/** The host the page was opened on; a trusted proxy may have replaced the Host header. */
export function requestHost(req: IncomingMessage): string | undefined {
  const fwd = req.headers["x-forwarded-host"];
  if ((TRUST_PROXY || isLoopback(req.socket.remoteAddress)) && typeof fwd === "string" && fwd) return fwd.split(",")[0]!.trim();
  return req.headers.host;
}
