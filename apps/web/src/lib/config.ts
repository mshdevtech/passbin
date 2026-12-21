/**
 * Signaling URL. Default: same origin at /ws (ws or wss to match the page), which Vite
 * proxies to the Node server in dev. It follows window.location, so localhost,
 * http://192.168.x.x and any https:// tunnel work with one port. Set VITE_SIGNALING_URL
 * in production if the server lives elsewhere.
 */
export const SIGNALING_URL: string =
  import.meta.env.VITE_SIGNALING_URL ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Base URL for the pairing QR / join link, meant to be opened on a phone:
 * 1. VITE_PUBLIC_URL if set (e.g. https://passbin.app);
 * 2. on localhost in dev: the same protocol and port on this machine's LAN IP
 *    (VITE_DEV_LAN_IP, detected in vite.config.ts), since a phone can't reach "localhost";
 * 3. otherwise the page's own origin (production domain, https tunnel, LAN IP).
 */
export function publicUrl(): { url: string; reachable: boolean } {
  const explicit = import.meta.env.VITE_PUBLIC_URL as string | undefined;
  if (explicit) return { url: explicit.replace(/\/+$/, ""), reachable: true };
  if (LOOPBACK.has(location.hostname)) {
    const lan = import.meta.env.VITE_DEV_LAN_IP as string | undefined;
    if (lan) return { url: `${location.protocol}//${lan}${location.port ? `:${location.port}` : ""}`, reachable: true };
    return { url: location.origin, reachable: false };
  }
  return { url: location.origin, reachable: true };
}

/**
 * Cloud buffer base URL (the production backend). Default: the page's own
 * origin, where Vite proxies /api to the local Node server in dev. "off" disables it:
 * then files only move peer-to-peer, as in v0.1.
 */
const cloudEnv = import.meta.env.VITE_CLOUD_URL as string | undefined;
export const CLOUD_URL: string | null = cloudEnv === "off" ? null : (cloudEnv ?? location.origin).replace(/\/+$/, "");
