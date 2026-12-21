import { useEffect, useRef, useState, type ReactElement, cloneElement } from "react";

const DELAY_MS = 180;
const GAP = 8;

/**
 * Fast custom tooltips for the whole app. Mount <TooltipLayer /> once; any element with a
 * `data-tip` attribute (set directly, or with <Tooltip text>) gets a tooltip after 180 ms of
 * hover or on keyboard focus. Positioned above the element, or below with
 * data-tip-placement="bottom", flipping when there's no room, and kept inside the viewport.
 * Use it only where it adds information: status badges, icon-only buttons, diagnostics.
 */
export function TooltipLayer() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number; below: boolean } | null>(null);
  const [visible, setVisible] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    const show = (el: HTMLElement, now = false) => {
      clearTimeout(timer.current);
      target.current = el;
      timer.current = setTimeout(() => {
        const text = el.getAttribute("data-tip");
        if (!text || !el.isConnected) return;
        const r = el.getBoundingClientRect();
        // data-tip-placement="bottom" (inbox badges): below, unless too close to the bottom edge.
        const below = el.getAttribute("data-tip-placement") === "bottom" ? r.bottom + 80 < window.innerHeight : r.top < 48;
        setTip({ text, x: r.left + r.width / 2, y: below ? r.bottom + GAP : r.top - GAP, below });
        setVisible(false);
        requestAnimationFrame(() => setVisible(true));
      }, now ? 0 : DELAY_MS);
    };
    const hide = () => {
      clearTimeout(timer.current);
      target.current = null;
      setTip(null);
      setVisible(false);
    };
    const tipEl = (e: Event) => (e.target instanceof Element ? (e.target.closest("[data-tip]") as HTMLElement | null) : null);
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = tipEl(e);
      if (el === target.current) return;
      if (el) show(el);
      else hide();
    };
    const focus = (e: FocusEvent) => {
      const el = tipEl(e);
      if (el && (e.target as HTMLElement).matches(":focus-visible")) show(el, true);
    };
    document.addEventListener("pointerover", over);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", hide);
    document.addEventListener("pointerdown", hide);
    window.addEventListener("scroll", hide, true);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", hide);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // Keep it inside the viewport once its size is known.
  const [shift, setShift] = useState(0);
  useEffect(() => {
    if (!tip || !box.current) return;
    const w = box.current.offsetWidth;
    const left = tip.x - w / 2;
    const max = window.innerWidth - GAP;
    setShift(left < GAP ? GAP - left : left + w > max ? max - (left + w) : 0);
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={box}
      role="tooltip"
      className={`tooltip${visible ? " show" : ""}${tip.below ? " below" : ""}`}
      style={{ left: tip.x + shift, top: tip.y }}
    >
      {tip.text}
    </div>
  );
}

/** Give one element a tooltip: <Tooltip text="…"><button>…</button></Tooltip>. */
export function Tooltip({ text, children }: { text: string; children: ReactElement<{ "data-tip"?: string }> }) {
  return cloneElement(children, { "data-tip": text });
}
