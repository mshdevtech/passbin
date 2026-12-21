import { toast } from "./toast";

/**
 * A tab opened before a deploy keeps running the old app (and its old protocol) until it is
 * reloaded. Compare our script with the one the server now serves, on focus and every 10 min,
 * and ask for a reload when they differ.
 */
export function watchForUpdates() {
  const mine = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src");
  if (!mine) return; // dev server
  let told = false;
  const check = async () => {
    if (told || document.visibilityState !== "visible") return;
    try {
      const html = await (await fetch("/", { cache: "no-store" })).text();
      const live = /<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/.exec(html)?.[1];
      if (live && live !== mine) {
        told = true;
        toast("PassBin was updated. Reload this page to get the new version.", "info", { sticky: true, action: { label: "Reload", run: () => location.reload() } });
      }
    } catch {
      /* offline: try later */
    }
  };
  document.addEventListener("visibilitychange", check);
  setInterval(check, 10 * 60 * 1000);
}
