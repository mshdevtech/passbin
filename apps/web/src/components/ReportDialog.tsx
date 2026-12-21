import { useEffect, useState, type FormEvent } from "react";
import { diagnostics, REPORT_MAX_CONTACT, REPORT_MAX_MESSAGE, sendReport } from "../lib/report";
import { errorText, toast } from "../lib/toast";

/**
 * "Report a problem": a short message, an optional way to reach the person, and (on by default,
 * shown in full) a few technical details. No room id, device names or files are ever included.
 */
export function ReportDialog({ devices, onClose }: { devices: number; onClose: () => void }) {
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [withDiag, setWithDiag] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const diag = diagnostics(devices);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (message.trim().length < 3 || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendReport({ message: message.trim(), ...(contact.trim() ? { contact: contact.trim() } : {}), ...(withDiag ? { diag } : {}) });
      toast("Thanks! Your report was sent.", "info");
      onClose();
    } catch (err) {
      setError(errorText(err));
      setSending(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal report" role="dialog" aria-modal="true" aria-label="Report a problem" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2>Report a problem</h2>
        <p className="muted small">PassBin is in beta. Tell us what went wrong or what felt confusing. Please don't include personal or sensitive information.</p>
        <label className="report-label" htmlFor="report-message">
          What happened?
        </label>
        <textarea
          id="report-message"
          className="text-input report-message"
          value={message}
          onChange={(e) => setMessage(e.target.value.slice(0, REPORT_MAX_MESSAGE))}
          rows={5}
          placeholder="E.g. the upload stopped at 99% on my phone…"
          autoFocus
          required
        />
        <div className="report-count muted">
          {message.length}/{REPORT_MAX_MESSAGE}
        </div>
        <label className="report-label" htmlFor="report-contact">
          How can we reach you? <span className="muted">(optional)</span>
        </label>
        <input
          id="report-contact"
          className="text-input"
          value={contact}
          onChange={(e) => setContact(e.target.value.slice(0, REPORT_MAX_CONTACT))}
          placeholder="Email or handle, only if you want a reply"
          autoComplete="off"
        />
        <label className="report-diag">
          <input type="checkbox" checked={withDiag} onChange={(e) => setWithDiag(e.target.checked)} />
          <span>
            Include technical details
            <span className="report-diag-list">
              {diag.version} · {diag.browser} on {diag.os} · {diag.screen} px · {diag.devices + 1} device{diag.devices ? "s" : ""} in room
            </span>
          </span>
        </label>
        {error && <p className="error small">{error}</p>}
        <div className="report-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={message.trim().length < 3 || sending}>
            {sending ? "Sending…" : "Send report"}
          </button>
        </div>
      </form>
    </div>
  );
}
