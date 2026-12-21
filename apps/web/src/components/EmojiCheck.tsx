import { useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { roomEmoji } from "../lib/sas";

/** The room emoji (lib/sas.ts), re-read every few seconds while shown (the key changes on join and rotation). */
export function useRoomEmoji(enabled: boolean) {
  const [emoji, setEmoji] = useState<string[] | null>(null);
  useEffect(() => {
    if (!enabled) return setEmoji(null);
    let alive = true;
    const read = () =>
      void roomEmoji().then(
        (e) => alive && setEmoji((cur) => (cur?.join("") === e?.join("") ? cur : e)),
        () => {},
      );
    read();
    const t = setInterval(read, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [enabled]);
  return emoji;
}

type Props = {
  /** Accessible name of the shield button, e.g. "Room encryption check". */
  label: string;
  /** Visible text next to the shield (optional: the per-device shield is icon-only). */
  text?: string;
  emoji: string[];
  help: string;
};

/**
 * A small shield button that opens a popover with 5 emoji and what they mean. Passive: nothing to
 * confirm. Opens on click or tap (not hover), closes on a tap outside it or Escape. The popover is
 * placed under the row that holds it (that row is position: relative), so it stays inside the menu.
 */
export function EmojiCheck({ label, text, emoji, help }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation(); // Escape closes this popover first, not the whole menu
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return (
    <span className="emoji-check" ref={ref}>
      <button type="button" className={`emoji-check-btn${text ? " with-text" : ""}${open ? " open" : ""}`} onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={label}>
        <ShieldCheck size={text ? 15 : 14} aria-hidden />
        {text && <span>{text}</span>}
      </button>
      {open && (
        <span className="emoji-check-pop" role="note">
          <span className="emoji-check-emoji" aria-label={`Emoji: ${emoji.join(" ")}`}>
            {emoji.join(" ")}
          </span>
          <span className="emoji-check-help">{help}</span>
        </span>
      )}
    </span>
  );
}
