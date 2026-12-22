import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import type { PairingCode, RemoteDevice } from "../hooks/useRoom";
import { copyOrWarn, urlParts } from "../lib/clipboard";
import { publicUrl } from "../lib/config";
import { currentKey } from "../lib/e2e";
import { toast } from "../lib/toast";
import { Check, Copy } from "lucide-react";
import { QrScanner } from "./QrScanner";
import { ago } from "./SessionMenu";

/** A PassBin join link (…/join/123456#k=<room key>), from the QR code or pasted: the code and the room key. */
export function parseJoinLink(text: string): { code: string; key?: string } | null {
  const m = text.match(/\/join\/(\d{6})\/?(?:[?][^#]*)?(?:#k=([\w.-]+))?/);
  return m ? { code: m[1]!, key: m[2] } : null;
}

type Props = {
  roomId: string;
  online: boolean;
  selfName: string;
  ownTabs: number;
  devices: RemoteDevice[];
  pairing: PairingCode | null;
  error: string | null;
  joined: number;
  onCreateCode: () => void;
  onJoin: (code: string, key?: string) => void;
  /** Items in this room's inbox, for the warning before joining another room. */
  itemCount: number;
  onClose: () => void;
};

export function AddDeviceModal({ roomId, online, selfName, ownTabs, devices, pairing, error, joined, onCreateCode, onJoin, itemCount, onClose }: Props) {
  const [mode, setMode] = useState<"show" | "join">("show");
  const [code, setCode] = useState("");
  const [linkKey, setLinkKey] = useState<string | undefined>(); // room key from a pasted join link
  const [scanned, setScanned] = useState(false); // a join link was scanned: camera off for good
  // Back to the camera if that join failed (bad or expired code), or when Join is opened again.
  useEffect(() => {
    if (error || mode === "show") setScanned(false);
  }, [error, mode]);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [joinedAtOpen] = useState(joined);
  const base = publicUrl();
  // A code is only shown if it belongs to the room this device is in right now.
  const valid = pairing && pairing.roomId === roomId && pairing.expiresAt > Date.now() ? pairing : null;
  // The room's encryption key rides in the fragment: browsers never send it to the server.
  const joinUrl = valid ? `${base.url}/join/${valid.code}#k=${currentKey()}` : null;
  const [linkCopied, setLinkCopied] = useState(false);

  // Whenever the modal is open without a valid code for the current room (just opened,
  // room changed, code used or expired, socket back), ask the server for a fresh one.
  const [asked, setAsked] = useState<string | null>(null);
  const lastCode = useRef("");
  if (valid) lastCode.current = valid.code;
  useEffect(() => {
    if (valid || !online || mode !== "show") return;
    const key = `${roomId}|${lastCode.current}`;
    if (asked === key) return; // already asked for this state; the reply is on its way
    setAsked(key);
    onCreateCode();
  }, [valid, online, mode, roomId, pairing, asked, onCreateCode]);
  useEffect(() => {
    // Retry if no code arrived (e.g. the request was lost during a reconnect).
    if (valid || !online) return;
    const t = setTimeout(() => setAsked(null), 4000);
    return () => clearTimeout(t);
  }, [valid, online, asked]);

  // Highlight devices that joined while the modal is open.
  const [initialIds] = useState(() => new Set(devices.map((d) => d.deviceId)));
  const newcomers = devices.filter((d) => !initialIds.has(d.deviceId));

  useEffect(() => {
    if (!joinUrl) return setQr(null);
    QRCode.toDataURL(joinUrl, { margin: 1, width: 440 }).then(setQr, () => setQr(null));
  }, [joinUrl]);

  useEffect(() => {
    if (joined > joinedAtOpen) onClose(); // this device just joined a room by code
  }, [joined, joinedAtOpen, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (code.length === 6) onJoin(code, linkKey);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Add device" onClick={(e) => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2>Add device</h2>

        {mode === "show" ? (
          <>
            <p className="muted">Scan with your phone, or open PassBin on the other device and enter the code.</p>
            <div className="qr">{qr ? <img src={qr} alt="QR code to join this room" width={220} height={220} /> : <div className="qr-placeholder" />}</div>
            {joinUrl && (
              <div className="join-row">
                <span className="muted small join-url">
                  {urlParts(joinUrl.replace(/^https?:\/\//, "").replace(/#.*$/, "")).map((part, i) => (
                    <Fragment key={i}>
                      {i > 0 && <wbr />}
                      {part}
                    </Fragment>
                  ))}
                </span>
                <button
                  className="icon-btn"
                  aria-label={linkCopied ? "Link copied" : "Copy link"}
                  data-tip="Copy link (includes the room's encryption key)"
                  onClick={async () => {
                    if (!(await copyOrWarn(joinUrl))) return;
                    setLinkCopied(true);
                    toast("Link copied", "info");
                    setTimeout(() => setLinkCopied(false), 1500);
                  }}
                >
                  {linkCopied ? <Check size={15} /> : <Copy size={15} />}
                </button>
              </div>
            )}
            {!base.reachable && (
              <p className="hint">This QR points at localhost. Open PassBin via your LAN IP or a tunnel to scan it from a phone.</p>
            )}
            {valid ? (
              <button
                className="code"
                data-tip="Click to copy the code"
                onClick={async () => {
                  if (!(await copyOrWarn(valid.code))) return;
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
              >
                {valid.code.slice(0, 3)} {valid.code.slice(3)}
              </button>
            ) : (
              <div className="code placeholder">{online ? "··· ···" : "offline"}</div>
            )}
            <p className="muted small">
              {copied ? "Code copied" : "Valid for 5 minutes, works once"} ·{" "}
              <button className="inline-link" onClick={onCreateCode} disabled={!online}>
                Generate new code
              </button>
            </p>
            {newcomers.length > 0 && (
              <p className="joined-note">
                ✓ {newcomers.map((d) => d.name).join(", ")} joined. The code above is fresh, so you can add another device.
              </p>
            )}
            <button className="link-btn" onClick={() => setMode("join")}>
              Join an existing room instead
            </button>
          </>
        ) : (
          <>
            <p className="muted">Scan the QR code on your other device, or enter its 6-digit code or link below. This browser will join its room.</p>
            {(devices.length > 0 || itemCount > 0) && (
              <p className="join-warning">
                {devices.length > 0
                  ? `This browser leaves its current room${devices.length <= 2 ? ` with ${devices.map((d) => d.name).join(" and ")}` : ` with ${devices.length} other devices`}. To come back, pair again with a code from one of them.`
                  : "This browser leaves its current room."}{" "}
                {itemCount > 0 && `Its ${itemCount === 1 ? "1 item stays" : `${itemCount} items stay`} on this device but won't show in the new room.`}
              </p>
            )}
            {/* The camera starts as soon as Join is shown, and stops when it's left (unmount). */}
            {!scanned && (
              <QrScanner
                onResult={(text) => {
                  const link = parseJoinLink(text);
                  if (!link) return false;
                  // One step: join right away; the modal closes once the room is joined.
                  setScanned(true);
                  setCode(link.code);
                  setLinkKey(link.key);
                  onJoin(link.code, link.key);
                  return true;
                }}
              />
            )}
            <form className="text-row" onSubmit={submit}>
              <input
                className="text-input code-input"
                value={code}
                onChange={(e) => {
                  // A pasted join link (…/join/123456#k=<room key>) works too, key included.
                  const link = parseJoinLink(e.target.value);
                  setLinkKey(link?.key);
                  setCode(link ? link.code : e.target.value.replace(/\D/g, "").slice(0, 6));
                }}
                placeholder="123456"
                inputMode="numeric"
                autoFocus={false} // a focused input pops up the phone keyboard over the camera view
                aria-label="6-digit code or join link"
              />
              <button className="btn primary" type="submit" disabled={code.length !== 6}>
                Join
              </button>
            </form>
            <button className="link-btn" onClick={() => setMode("show")}>
              Show my code instead
            </button>
          </>
        )}
        {error && <p className="error">{error}</p>}

        <div className="device-list">
          <h3>Devices in this room</h3>
          <ul>
            <li>
              <span className="dot on" aria-hidden>●</span>
              <span className="device-list-name">{selfName}</span>
              <span className="device-list-state">This device{ownTabs > 1 ? ` · ${ownTabs} tabs` : ""}</span>
            </li>
            {devices.map((d) => (
              <li key={d.deviceId} className={initialIds.has(d.deviceId) ? undefined : "new"}>
                <span className={d.online ? "dot on" : "dot"} aria-hidden>●</span>
                <span className="device-list-name">{d.name}</span>
                <span className={`device-list-state${d.online ? " on" : ""}`}>
                  {d.online ? (d.conns.length > 1 ? `Online · ${d.conns.length} tabs` : "Online") : `Offline · ${ago(d.lastSeen)}`}
                </span>
              </li>
            ))}
          </ul>
          {devices.length === 0 && (
            <p className="device-list-empty">
              {mode === "show" ? "No other devices yet. Scan the QR code or enter the code on the device you want to add." : "No other devices yet."}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
