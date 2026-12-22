import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { onToast, TOAST_MS, type Toast } from "../lib/toast";

/** One auto-dismiss timer per toast id, kept outside React state so re-renders and new toasts never touch it. */
type Timer = { handle?: ReturnType<typeof setTimeout>; deadline: number; paused?: boolean };

export function Toasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, Timer>());

  const dismiss = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t?.handle) clearTimeout(t.handle);
    timers.current.delete(id);
    setToasts((ts) => ts.filter((x) => x.id !== id));
  }, []);

  const start = useCallback(
    (id: number, ms: number) => {
      const t: Timer = { deadline: Date.now() + ms };
      t.handle = setTimeout(() => dismiss(id), ms);
      timers.current.set(id, t);
    },
    [dismiss],
  );

  useEffect(() => {
    const off = onToast((t) => {
      setToasts((ts) => {
        // Same text again replaces the old one, and at most 3 stay on screen. Countdowns are never
        // dropped: each one is the only way to undo its delete.
        const next = [...ts.filter((x) => x.text !== t.text || x.countdown), t];
        const last = next.slice(-3);
        const keep = next.filter((x) => x.countdown || last.includes(x));
        const drop = ts.filter((x) => !keep.includes(x));
        for (const d of drop) {
          const tm = timers.current.get(d.id);
          if (tm?.handle) clearTimeout(tm.handle);
          timers.current.delete(d.id);
        }
        return keep;
      });
      if (!t.sticky) start(t.id, t.duration ?? TOAST_MS[t.kind]);
    });
    // A tab that was in the background (timers frozen on phones) clears what is overdue on return.
    const sweep = () => {
      if (document.visibilityState !== "visible") return;
      for (const [id, t] of timers.current) if (t.handle && Date.now() >= t.deadline) dismiss(id);
    };
    document.addEventListener("visibilitychange", sweep);
    const all = timers.current;
    return () => {
      off();
      document.removeEventListener("visibilitychange", sweep);
      for (const t of all.values()) if (t.handle) clearTimeout(t.handle);
      all.clear();
    };
  }, [start, dismiss]);

  // A mouse over a toast holds it (to read or click). Touch never pauses: there's no "leave" to resume on.
  // Even a hold that never sees "leave" (window lost the mouse) ends after 15 s.
  const pause = (id: number) => (e: PointerEvent) => {
    const t = timers.current.get(id);
    if (e.pointerType !== "mouse" || !t || t.paused || toasts.find((x) => x.id === id)?.countdown) return;
    clearTimeout(t.handle);
    t.paused = true;
    t.deadline = Date.now() + 15_000;
    t.handle = setTimeout(() => dismiss(id), 15_000);
  };
  // Leaving: close 2 s later (or sooner if it was about to close anyway).
  const resume = (id: number) => (e: PointerEvent) => {
    const t = timers.current.get(id);
    if (e.pointerType !== "mouse" || !t?.paused) return;
    clearTimeout(t.handle);
    start(id, 2000);
  };

  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}${t.countdown ? " countdown" : ""}`} onPointerEnter={pause(t.id)} onPointerLeave={resume(t.id)}>
          <span>{t.text}</span>
          {t.action && (
            <button
              className="btn small primary"
              onClick={() => {
                t.action!.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            ×
          </button>
          {t.countdown && <div className="toast-bar" style={{ animationDuration: `${t.duration ?? TOAST_MS[t.kind]}ms` }} aria-hidden />}
        </div>
      ))}
    </div>
  );
}
