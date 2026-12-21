import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "../lib/toast";

/** How long a delete can be undone before it reaches the other devices and the cloud. */
export const UNDO_MS = 6000;

type Pending = { ids: string[]; room: string; timer: ReturnType<typeof setTimeout> };

/**
 * Deletes apply to every device of the room, so they wait a few seconds first: the items
 * disappear here at once, a toast offers Undo, and only then the delete is sent. A room change
 * drops whatever is still waiting (it belongs to the room that was left); closing the tab sends it.
 */
export function useUndoDelete(roomId: string, commit: (ids: string[]) => void) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const pending = useRef(new Map<number, Pending>());
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const roomRef = useRef(roomId);
  roomRef.current = roomId;
  const nextId = useRef(1);

  const unhide = (ids: string[]) =>
    setHidden((h) => {
      const next = new Set(h);
      ids.forEach((id) => next.delete(id));
      return next;
    });

  const finish = useCallback((key: number) => {
    const p = pending.current.get(key);
    if (!p) return;
    pending.current.delete(key);
    clearTimeout(p.timer);
    if (p.room === roomRef.current) commitRef.current(p.ids);
    unhide(p.ids);
  }, []);

  /** Hide `ids` now and delete them everywhere after UNDO_MS, unless undone. */
  const remove = useCallback(
    (ids: string[], label: string) => {
      if (!ids.length) return;
      const key = nextId.current++;
      setHidden((h) => new Set([...h, ...ids]));
      pending.current.set(key, { ids, room: roomRef.current, timer: setTimeout(() => finish(key), UNDO_MS) });
      toast(label, "info", {
        duration: UNDO_MS,
        countdown: true,
        action: {
          label: "Undo",
          run: () => {
            const p = pending.current.get(key);
            if (!p) return;
            clearTimeout(p.timer);
            pending.current.delete(key);
            unhide(p.ids);
          },
        },
      });
    },
    [finish],
  );

  // Another room: what was waiting belonged to the old one, so it is dropped (shown again if we come back).
  useEffect(() => {
    for (const [key, p] of pending.current) {
      if (p.room === roomId) continue;
      clearTimeout(p.timer);
      pending.current.delete(key);
    }
    setHidden(new Set());
  }, [roomId]);

  // Leaving the page: send what's waiting now rather than lose it.
  useEffect(() => {
    const flush = () => [...pending.current.keys()].forEach(finish);
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [finish]);

  return { hidden, remove };
}
