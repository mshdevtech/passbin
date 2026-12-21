import { useEffect } from "react";

/**
 * Screen Wake Lock, shared by every caller: the screen stays on while at least one holder wants
 * it, so parallel transfers can't release it early. Fails silently where the API is missing
 * (older Safari, Firefox before 126, plain-http pages) or the browser says no (battery saver).
 */
let holders = 0;
let sentinel: WakeLockSentinel | null = null;
let pending: Promise<void> | null = null;

const supported = () => typeof navigator !== "undefined" && "wakeLock" in navigator && window.isSecureContext;

function acquire() {
  if (!supported() || sentinel || pending || document.visibilityState !== "visible") return;
  pending = navigator.wakeLock
    .request("screen")
    .then((s) => {
      // Released by the browser (tab hidden, battery saver): forget it, so it's asked for again.
      s.addEventListener("release", () => sentinel === s && (sentinel = null));
      if (holders > 0) sentinel = s;
      else void s.release().catch(() => {}); // every transfer finished while we were asking
    })
    .catch(() => {})
    .finally(() => (pending = null));
}

function release() {
  const s = sentinel;
  sentinel = null;
  void s?.release().catch(() => {});
}

// The browser drops the lock whenever the tab is hidden: take it again on return if still needed.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && holders > 0) acquire();
  });
}

/** Keep the screen on while `active` (one hold per component; released on false or unmount). */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    holders++;
    acquire();
    return () => {
      if (--holders === 0) release();
    };
  }, [active]);
}
