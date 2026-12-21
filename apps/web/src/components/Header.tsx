import { useEffect, useRef, useState } from "react";
import type { RemoteDevice } from "../hooks/useRoom";
import type { LinkInfo } from "../hooks/useInbox";
import { SessionMenu } from "./SessionMenu";
import { DestructClock } from "./DestructClock";
import { Plus } from "lucide-react";
import { reloadPage } from "../lib/reload";
import { toast } from "../lib/toast";

type Props = {
  selfName: string;
  ownTabs: number;
  devices: RemoteDevice[];
  onAddDevice: () => void;
  onRemove: (deviceId: string) => void;
  onLeave: () => void;
  onDisconnectAll: () => void;
  onDestroy: () => void;
  selfHost: boolean;
  hostId: string;
  destructAt: number | null;
  onAutoDestruct: (minutes: number | null) => void;
  /** The direct link to each device (state, round-trip time, link emoji), read while the menu is open. */
  links: () => Promise<Record<string, LinkInfo>>;
  /** An upload or download is running (the same flag that holds the Wake Lock). */
  transferring: boolean;
};

export function Header({ selfName, ownTabs, devices, onAddDevice, onRemove, onLeave, onDisconnectAll, onDestroy, selfHost, hostId, destructAt, onAutoDestruct, links, transferring }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const total = devices.length + 1; // this device + every paired device
  // A phone tab in the background drops off for a moment: keep counting it as online for 30 s,
  // so the header doesn't flap. (Delivery doesn't depend on this; queued items go on return.)
  const lastOn = useRef(new Map<string, number>());
  const [, tick] = useState(0);
  const now = Date.now();
  for (const d of devices) if (d.online) lastOn.current.set(d.deviceId, now);
  const shownOnline = (d: RemoteDevice) => d.online || now - (lastOn.current.get(d.deviceId) ?? 0) < 30_000;
  const hasGrace = devices.some((d) => !d.online && shownOnline(d));
  useEffect(() => {
    if (!hasGrace) return;
    const t = setTimeout(() => tick((n) => n + 1), 5000);
    return () => clearTimeout(t);
  });
  const online = devices.filter(shownOnline).length + 1;

  return (
    <header className="header">
      <div className="brand">
        <button
          type="button"
          className="logo"
          title="Reload PassBin"
          aria-label="PassBin, reload the page"
          onClick={() => {
            // Mid-transfer, a stray tap would cut it off: ask first. Otherwise reload right away.
            if (!transferring) return reloadPage();
            toast("A transfer is still running. Reloading stops it.", "info", {
              duration: 6000,
              action: { label: "Reload anyway", run: () => reloadPage(true) },
            });
          }}
        >
          Pass<span>Bin</span>
        </button>
        <span className="beta-badge" title="PassBin is in beta: thanks for testing, and please report anything odd">
          beta
        </span>
      </div>
      <div className="header-right">
        <DestructClock destructAt={destructAt} onSet={onAutoDestruct} canSet={selfHost} />
        <div className="session">
          <button
            className={`device-badge${menuOpen ? " open" : ""}`}
            onClick={() => setMenuOpen((o) => !o)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <span className={online > 1 ? "dot on" : "dot"}>●</span>
            <span className="device-badge-text">
              {total === 1 ? "Only this device" : online === total ? `${total} devices` : `${online} of ${total} online`}
            </span>
            <span className="caret">▾</span>
          </button>
          {menuOpen && (
            <SessionMenu
              selfName={selfName}
              ownTabs={ownTabs}
              devices={devices}
              onRemove={onRemove}
              onLeave={onLeave}
              onDisconnectAll={onDisconnectAll}
              onDestroy={onDestroy}
              selfHost={selfHost}
              hostId={hostId}
              onClose={() => setMenuOpen(false)}
              links={links}
            />
          )}
        </div>
        <button className="btn primary add-device" onClick={onAddDevice} aria-label="Add device">
          <Plus size={16} strokeWidth={2.5} aria-hidden />
          <span>
            Add<span className="add-device-rest"> device</span>
          </span>
        </button>
      </div>
    </header>
  );
}
