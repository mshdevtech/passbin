import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import type { RemoteDevice } from "../hooks/useRoom";
import type { LinkInfo } from "../hooks/useInbox";
import { EmojiCheck, useRoomEmoji } from "./EmojiCheck";

type Props = {
  selfName: string;
  ownTabs: number;
  devices: RemoteDevice[];
  onRemove: (deviceId: string) => void;
  onLeave: () => void;
  onDisconnectAll: () => void;
  onDestroy: () => void;
  selfHost: boolean;
  hostId: string;
  onClose: () => void;
  /** The direct link to each device (state, round-trip time, link emoji), polled while the menu is open. */
  links: () => Promise<Record<string, LinkInfo>>;
};

type Confirm = null | "leave" | "all" | "destroy" | { remove: RemoteDevice };

export function SessionMenu({ selfName, ownTabs, devices, onRemove, onLeave, onDisconnectAll, onDestroy, selfHost, hostId, onClose, links }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [link, setLink] = useState<Record<string, LinkInfo> | null>(null); // null until the first read
  const emoji = useRoomEmoji(devices.length > 0);
  const hostName = devices.find((d) => d.deviceId === hostId)?.name;

  // Direct links (state, RTT from getStats(), link emoji), only while the menu is open (every 2.5 s).
  useEffect(() => {
    let alive = true;
    const read = () => void links().then((l) => alive && setLink(l), () => {});
    read();
    const t = setInterval(read, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [links]);

  // Close on outside click or Escape.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const confirmBox = (text: string, action: string, run: () => void) => (
    <div className="menu-confirm">
      <p>{text}</p>
      <div className="menu-confirm-actions">
        <button className="btn small" onClick={() => setConfirm(null)}>
          Cancel
        </button>
        <button
          className="btn small danger"
          onClick={() => {
            run();
            onClose();
          }}
        >
          {action}
        </button>
      </div>
    </div>
  );

  return (
    <div className="menu" role="menu" ref={ref}>
      {emoji && devices.length > 0 && (
        <div className="menu-room-check">
          <EmojiCheck
            label="Room encryption check"
            text="Room encryption"
            emoji={emoji}
            help="If these emoji match on all devices in this room, you share the same room key."
          />
        </div>
      )}
      <div className="menu-label">Devices in this room</div>
      <ul className="menu-devices">
        <li>
          <span className="dot on">●</span>
          <span className="menu-device-name">
            {selfName}
            <span className="menu-state">
              {selfHost ? "You (Host)" : "This device"}
              {ownTabs > 1 ? ` · ${ownTabs} tabs` : ""}
            </span>
          </span>
        </li>
        {devices.map((d) => (
          <li key={d.deviceId}>
            <span className={d.online ? "dot on" : "dot"}>●</span>
            <span className="menu-device-name">
              {d.name}
              {d.deviceId === hostId && <span className="host-tag" data-tip="Created this room">Host</span>}
              {d.conns.length > 1 && <span className="muted"> ({d.conns.length} tabs)</span>}
              <span className={`menu-state ${d.online ? "on" : ""}`}>
                {d.online ? "Online" : `Offline · ${ago(d.lastSeen)}`}
                {d.online && <LinkState name={d.name} info={link ? (link[d.deviceId] ?? null) : undefined} />}
              </span>
            </span>
            {selfHost && (
              <button
                className="menu-remove"
                onClick={() => setConfirm({ remove: d })}
                aria-label={`Remove ${d.name}`}
                data-tip={`Remove ${d.name}`}
              >
                <Trash2 size={16} />
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="menu-divider" />
      {confirm && typeof confirm === "object" ? (
        confirmBox(
          `Remove ${confirm.remove.name}? It leaves the room, its inbox is cleared and it has to be paired again. The rest of the room keeps its files.`,
          "Remove",
          () => onRemove(confirm.remove.deviceId),
        )
      ) : confirm === "leave" ? (
        confirmBox("Leave this room? This device's inbox is cleared and it has to be paired again.", "Leave", onLeave)
      ) : confirm === "all" ? (
        confirmBox("Unpair every other device? Your inbox stays here; they start over and have to be paired again.", "Disconnect all", onDisconnectAll)
      ) : confirm === "destroy" ? (
        confirmBox("Destroy the room for everyone? All files are deleted from every device and the cloud, and every device leaves the room. This can't be undone.", "Destroy", onDestroy)
      ) : (
        <>
          <button className="menu-item" role="menuitem" onClick={() => setConfirm("leave")}>
            Leave this room
            <span className="menu-sub">Only this device leaves; the room stays for the others</span>
          </button>
          {selfHost && devices.length > 0 && (
            <button className="menu-item danger" role="menuitem" onClick={() => setConfirm("all")}>
              Disconnect all devices
              <span className="menu-sub">Unpair every other device; your inbox stays</span>
            </button>
          )}
          {selfHost ? (
            <button className="menu-item danger" role="menuitem" onClick={() => setConfirm("destroy")}>
              Destroy &amp; clear all
              <span className="menu-sub">Delete every file on all devices and the cloud, and close the room</span>
            </button>
          ) : (
            <p className="menu-note">
              Only the host{hostName ? ` (${hostName})` : ""} can remove devices or destroy the room.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** "42 min" until `t`. */
export function left(t: number) {
  const m = Math.max(0, Math.ceil((t - Date.now()) / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

/** "seen 5 min ago" style label for an offline device. */
export function ago(t: number) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "seen just now";
  if (s < 3600) return `seen ${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `seen ${Math.floor(s / 3600)} h ago`;
  return `seen ${Math.floor(s / 86400)} d ago`;
}

/**
 * The direct link to an online device: RTT and a shield with its link emoji when it's up; otherwise
 * why there's no RTT (still connecting, or no direct link: transfers then go through the cloud).
 * info: undefined before the first read, null when this tab has no peer connection to it.
 */
function LinkState({ name, info }: { name: string; info: LinkInfo | null | undefined }) {
  if (info === undefined) return null;
  if (!info || info.state !== "open") {
    return (
      <span className="link-note" data-tip={info?.state === "failed" ? `No direct connection to ${name}. Files go through the cloud buffer when they fit.` : `Setting up the direct connection to ${name}`}>
        {info?.state === "failed" ? "No direct link" : "Connecting…"}
      </span>
    );
  }
  return (
    <>
      {info.rtt !== undefined && (
        <span className="rtt" data-tip="Round-trip time of the direct connection">
          {Math.max(1, Math.round(info.rtt))} ms
        </span>
      )}
      {info.emoji && (
        <EmojiCheck
          label={`Direct link check with ${name}`}
          emoji={info.emoji}
          help={`Direct link check — matches only between this device and ${name} to confirm the connection wasn't intercepted.`}
        />
      )}
    </>
  );
}
