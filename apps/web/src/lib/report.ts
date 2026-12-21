import { REPORT_MAX_CONTACT, REPORT_MAX_MESSAGE } from "@passbin/protocol";
import { CLOUD_URL } from "./config";
import { e2eAvailable } from "./e2e";

export { REPORT_MAX_CONTACT, REPORT_MAX_MESSAGE };

/** Technical details sent with a report when "Include technical details" is on. Nothing identifying. */
export function diagnostics(devices: number) {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Other";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Other";
  return {
    version: (import.meta.env.VITE_APP_VERSION as string | undefined) ?? "dev",
    browser,
    os,
    screen: window.innerWidth,
    lang: navigator.language,
    devices,
    e2e: e2eAvailable,
    cloud: CLOUD_URL !== null,
    touch: matchMedia("(hover: none) and (pointer: coarse)").matches,
  };
}

/** Send a report to this server's /api/report. Throws with a readable message on failure. */
export async function sendReport(report: { message: string; contact?: string; diag?: object }) {
  const base = CLOUD_URL ?? location.origin;
  const res = await fetch(`${base}/api/report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report) });
  if (res.ok) return;
  if (res.status === 429) throw new Error("Too many reports from here for now. Please try again in an hour.");
  if (res.status === 503) throw new Error("Reports aren't set up on this server yet.");
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new Error(body?.error ?? `The server answered ${res.status}.`);
}
