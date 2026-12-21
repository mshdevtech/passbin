export type Toast = {
  id: number;
  text: string;
  kind: "error" | "info";
  /** Stay until dismissed (only for toasts with an action the user should see, like Reload). */
  sticky?: boolean;
  /** Override the auto-dismiss time, in ms. */
  duration?: number;
  action?: { label: string; run: () => void };
  /**
   * The toast stands for a deadline (like an Undo window): a bar fills up until it closes, and
   * hovering doesn't hold it, so the bar always matches the real deadline.
   */
  countdown?: true;
};

type Listener = (t: Toast) => void;
const listeners = new Set<Listener>();
let next = 1;

/** Auto-dismiss times: info 4 s, errors 6 s. */
export const TOAST_MS = { info: 4000, error: 6000 } as const;

/** Show a short message at the bottom of the screen. Every toast can be dismissed by hand. */
export function toast(text: string, kind: Toast["kind"] = "error", opts: Pick<Toast, "sticky" | "action" | "duration" | "countdown"> = {}) {
  const t = { id: next++, text, kind, ...opts };
  listeners.forEach((l) => l(t));
}

export function onToast(l: Listener) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message || e.name : String(e));
