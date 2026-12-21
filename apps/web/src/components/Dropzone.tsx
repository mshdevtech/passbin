import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "../lib/toast";
import { CLOUD_MAX_FILES } from "@passbin/protocol";
import { Cloud } from "lucide-react";

type Props = {
  dragging: boolean;
  connected: boolean;
  onFiles: (files: FileList | File[]) => void;
  onText: (text: string) => void;
  keepCloud: boolean;
  onKeepCloud: (on: boolean) => void;
  cloudFiles: number;
  cloudLimit: boolean;
};

const MAX_HEIGHT = 240; // px; the composer scrolls inside past this
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const touchOnly = matchMedia("(hover: none) and (pointer: coarse)").matches;

/** Files in a paste: screenshots and copied files, from clipboardData.files or .items. */
function pastedFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files = [...dt.files];
  if (!files.length) for (const it of dt.items) if (it.kind === "file") { const f = it.getAsFile(); if (f) files.push(f); }
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ").replace(/:/g, ".");
  return files.map((f, i) =>
    f.name && !/^image\.\w+$/.test(f.name)
      ? f
      : new File([f], `Pasted image ${stamp}${i ? ` (${i + 1})` : ""}.${f.type.split("/")[1] || "png"}`, { type: f.type, lastModified: f.lastModified }),
  );
}

export function Dropzone({ dragging, connected, onFiles, onText, keepCloud, onKeepCloud, cloudFiles, cloudLimit }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");

  // Grow with the content, up to MAX_HEIGHT.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [text]);

  // ⌘V / Ctrl+V anywhere: pasted screenshots and files go to the inbox. In a text field only
  // when the clipboard holds no text, so pasting words still types them.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const inField = !!(e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]");
      const pastedText = e.clipboardData?.getData("text/plain") ?? "";
      if (inField && pastedText) return;
      const files = pastedFiles(e.clipboardData);
      if (!files.length) {
        // Text pasted with nothing focused: drop it into the composer, ready to send.
        if (!inField && pastedText.trim() && !document.querySelector("dialog[open], .modal")) {
          e.preventDefault();
          setText((t) => (t ? `${t}\n${pastedText}` : pastedText));
          area.current?.focus();
        }
        return;
      }
      e.preventDefault();
      toast(files.length === 1 ? `Sending pasted "${files[0]!.name}"` : `Sending ${files.length} pasted files`, "info");
      onFiles(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [onFiles]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    // Keep indentation (code); only surrounding blank lines and trailing spaces go.
    const t = text.replace(/^\s*\n/, "").replace(/\s+$/, "");
    if (!t.trim()) return;
    onText(t);
    setText("");
  };

  // Enter sends; Shift+Enter is a newline (on touch keyboards Enter stays a newline, use Send).
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !touchOnly && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <section className="send">
      <div
        className={`dropzone${dragging ? " dragging" : ""}`}
        onClick={() => input.current?.click()}
        role="button"
        tabIndex={0}
      >
        <div className="dropzone-icon">⇪</div>
        {/* Phones and tablets can't drag files in or press ⌘V / Ctrl+V: just tap to pick. */}
        <div className="dropzone-title">{touchOnly ? "Tap to choose files" : "Drop files here"}</div>
        <div className="dropzone-sub">
          {connected
            ? touchOnly
              ? "Shared with all paired devices"
              : `or click to choose · paste with ${isMac ? "⌘V" : "Ctrl+V"} · shared with all paired devices`
            : touchOnly
              ? "Use Add device to pair your computer or another phone"
              : "or click to choose · use Add device to pair your phone or another computer"}
        </div>
        <div className="cloud-opt" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <label data-tip="Applies to files and text. Off: everything goes directly to your online devices (P2P) and never touches the cloud. On: files up to 50 MB and texts are also kept, end-to-end encrypted, for 24 h so devices that are offline now can get them later." data-tip-placement="bottom" tabIndex={-1}>
            <input type="checkbox" checked={keepCloud} onChange={(e) => onKeepCloud(e.target.checked)} />
            <Cloud size={13} aria-hidden /> Keep in cloud (24h, max 50 MB)
          </label>
          {keepCloud && (
            <span
              className={`cloud-slots${cloudFiles >= CLOUD_MAX_FILES ? " full" : ""}`}
              tabIndex={0}
              data-tip={`Files kept in the cloud for this room. Only files count toward the limit of ${CLOUD_MAX_FILES}; texts and links don't.`}
              data-tip-placement="bottom"
            >
              Cloud files: {Math.min(cloudFiles, CLOUD_MAX_FILES)}/{CLOUD_MAX_FILES}
            </span>
          )}
        </div>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) onFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
      {cloudLimit && (
        <div className="cloud-limit" role="alert">
          Cloud limit reached ({CLOUD_MAX_FILES}/{CLOUD_MAX_FILES} files). Delete old cloud files or uncheck 'Keep in cloud' to send via P2P.
        </div>
      )}
      <form className="composer" onSubmit={submit}>
        <div className="composer-field">
          <textarea
            ref={area}
            className="text-input"
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Paste text, a link or code..."
            aria-label="Text to send"
          />
          {!touchOnly && <div className="composer-hint">Enter to send · Shift + Enter for newline</div>}
        </div>
        <button className="btn primary" type="submit" disabled={!text.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}
