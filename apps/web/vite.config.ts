import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const SIGNALING = process.env.SIGNALING_TARGET ?? "http://localhost:8787";
// Cloud buffer API: the Node server's temp-dir store by default; `npm run dev:cf` is on :8788.
const CLOUD = process.env.CLOUD_TARGET ?? SIGNALING;

/** This machine's LAN IPv4 (prefers 192.168/10/172.16-31), so the pairing QR works from a phone. */
function lanIp(): string {
  const all = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i!.address);
  const rank = (ip: string) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return all.sort((a, b) => rank(a) - rank(b))[0] ?? "";
}

export default defineConfig({
  plugins: [react()],
  define: {
    "import.meta.env.VITE_DEV_LAN_IP": JSON.stringify(process.env.VITE_DEV_LAN_IP ?? lanIp()),
    // App version for bug reports ("Report a problem").
    "import.meta.env.VITE_APP_VERSION": JSON.stringify((JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version),
  },
  server: {
    host: true, // listen on the LAN so phones can open http://<your-ip>:5173
    // Tunnels (cloudflared, ngrok, localtunnel) send their own Host header.
    allowedHosts: [".trycloudflare.com", ".ngrok-free.app", ".ngrok.io", ".loca.lt", ...(process.env.ALLOWED_HOSTS?.split(",") ?? [])],
    proxy: {
      // Same-origin signaling: one port to expose, works over http LAN and https tunnels.
      "/ws": { target: SIGNALING, ws: true, xfwd: true },
      "/api": { target: CLOUD, changeOrigin: true },
    },
  },
  preview: { host: true },
});
