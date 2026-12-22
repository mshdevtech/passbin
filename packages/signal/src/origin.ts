/**
 * May a page from `origin` open the signaling socket on `host`? Browsers always send Origin and
 * let any site connect, so other sites' pages are refused here. Clients that aren't browsers
 * send none and are let in: they could claim any origin anyway.
 * `extra`: more allowed origins, comma-separated ("https://app.example.com").
 */
export function originAllowed(origin: string | null | undefined, host: string | null | undefined, extra = ""): boolean {
  if (!origin) return true;
  if (extra.split(",").some((o) => o.trim() === origin)) return true;
  try {
    return new URL(origin).host === host?.toLowerCase();
  } catch {
    return false; // "null": a sandboxed frame or a local file
  }
}
