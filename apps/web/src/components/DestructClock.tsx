import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Clock } from "lucide-react";
import { DESTRUCT_CHOICES_MIN } from "@passbin/protocol";

type Props = { destructAt: number | null; onSet: (minutes: number | null) => void; canSet: boolean };

/** mm:ss (or h:mm:ss) left until `t`. */
export function countdown(t: number) {
  const s = Math.max(0, Math.ceil((t - Date.now()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

/**
 * Room auto-destruct, in the header: a clock that shows the live countdown when it's on, and a
 * small popover to pick Off / 10 / 15 / 30 min / 1 hour. The time is kept by the room (cloud
 * copy), so every device shows the same countdown, also after the host leaves.
 */
export function DestructClock({ destructAt, onSet, canSet }: Props) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  // Fixed to the viewport, right-aligned with the button, never past 12 px from either edge.
  const [pos, setPos] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (!r) return;
      const vw = document.documentElement.clientWidth;
      const w = Math.min(240, vw - 24);
      // Right-aligned with the button when it fits; otherwise slid right to stay 12 px from the left edge.
      const left = Math.min(Math.max(12, r.right - w), vw - 12 - w);
      setPos({ top: r.bottom + 6, left, width: w });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useEffect(() => {
    if (!destructAt) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [destructAt]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Only the host sets the timer. Other devices see a running countdown, and nothing when it's off.
  if (!canSet && !destructAt) return null;
  const pick = (min: number | null) => {
    onSet(min);
    setOpen(false);
  };
  return (
    <div className="destruct" ref={ref}>
      <button
        ref={btn}
        className={`destruct-btn${destructAt ? " on" : ""}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={destructAt ? `Auto-destruct in ${countdown(destructAt)}` : "Auto-destruct"}
        data-tip={open ? undefined : destructAt ? "Auto-destruct: the room and all files are destroyed when the timer ends" : "Auto-destruct: destroy the room after a set time"}
        data-tip-placement="bottom"
      >
        <Clock size={15} aria-hidden />
        <span className="destruct-label">Auto-destruct</span>
        {destructAt && <span className="destruct-time">{countdown(destructAt)}</span>}
      </button>
      {open && (
        <div className="destruct-pop" role="menu" style={pos}>
          <div className="menu-label">Auto-destruct room</div>
          {!canSet ? (
            <p className="destruct-note">The host set this room to be destroyed when the timer runs out. Only the host can change it.</p>
          ) : (
            <>
              <button role="menuitemradio" aria-checked={!destructAt} className={!destructAt ? "sel" : ""} onClick={() => pick(null)}>
                Off
              </button>
              {DESTRUCT_CHOICES_MIN.map((m) => (
                <button key={m} role="menuitemradio" aria-checked={false} onClick={() => pick(m)}>
                  {m === 60 ? "1 hour" : `${m} min`}
                </button>
              ))}
              <p className="destruct-note">When the timer ends, every device's files and the cloud copy are deleted, and the room closes.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
