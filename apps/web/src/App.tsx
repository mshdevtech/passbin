import { useCallback, useEffect, useRef, useState } from "react";
import { useRoom } from "./hooks/useRoom";
import { useInbox } from "./hooks/useInbox";
import { useUndoDelete } from "./hooks/useUndoDelete";
import { useWakeLock } from "./hooks/useWakeLock";
import { Header } from "./components/Header";
import { Dropzone } from "./components/Dropzone";
import { Inbox } from "./components/Inbox";
import { AddDeviceModal } from "./components/AddDeviceModal";
import { Toasts } from "./components/Toasts";
import { TooltipLayer } from "./components/Tooltip";
import { About } from "./components/About";
import { ReportDialog } from "./components/ReportDialog";
import { e2eAvailable } from "./lib/e2e";
import { Lock } from "lucide-react";
import { packZip, readDrop, shouldZip, zipName, type Picked } from "./lib/bundle";
import { CLOUD_MAX_FILE, CLOUD_MAX_FILES } from "@passbin/protocol";
import { errorText, toast } from "./lib/toast";

export function App() {
  const resetInbox = useRef<(purge: boolean) => void>(() => {});
  const room = useRoom((purge) => resetInbox.current(purge));
  const inbox = useInbox(room.client, room.self, room.connId, room.devices, room.roomId, room.hostId);
  // Delete and Clear all reach every device, so they wait a few seconds with Undo first.
  const undoable = useUndoDelete(room.roomId, inbox.remove);
  const visibleItems = undoable.hidden.size ? inbox.items.filter((x) => !undoable.hidden.has(x.id)) : inbox.items;
  resetInbox.current = (purge) => inbox.resetLocal(false, purge);
  inbox.onRoomDestroyed.current = (announce, by) => (announce ? room.destroyRoom(by) : room.onDestroyed(by));
  const destroyAll = useCallback(async () => {
    await inbox.destroyAll();
    room.destroyRoom({ self: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inbox.destroyAll, room.destroyRoom]);
  const { sendFiles: sendEach, cloudFiles } = inbox;
  // "Keep in cloud (24h, max 50 MB)": off by default, so files go P2P only; the choice is remembered.
  const [keepCloud, setKeepCloudState] = useState(() => localStorage.getItem("passbin.keepCloud") === "1");
  const setKeepCloud = useCallback((on: boolean) => {
    localStorage.setItem("passbin.keepCloud", on ? "1" : "0");
    setKeepCloudState(on);
    setCloudLimit(false);
  }, []);
  const [cloudLimit, setCloudLimit] = useState(false); // the last send was blocked: 10/10 cloud files
  const cloudFilesRef = useRef(cloudFiles);
  cloudFilesRef.current = cloudFiles;
  const keepCloudRef = useRef(keepCloud);
  keepCloudRef.current = keepCloud;
  /**
   * Every way files come in (drop, picker, paste) goes through here: a folder or more than
   * 10 files (≤ 250 MB) become one .zip; big files go P2P one at a time per device.
   */
  const sendFiles = useCallback(
    async (input: FileList | File[] | { picked: Picked[]; folders: string[] }) => {
      const { picked, folders } = "picked" in input ? input : { picked: [...input].map((f) => ({ file: f, path: f.name })), folders: [] as string[] };
      if (!picked.length) return;
      const { zip, total } = shouldZip(picked, folders.length > 0);
      let files = picked.map((p) => p.file);
      if (zip) {
        toast(`Packing ${picked.length} files into a single ZIP...`, "info");
        try {
          const z = await packZip(picked, zipName(picked, folders));
          toast(`Packed ${picked.length} files into "${z.name}" (${(z.size / 1e6).toFixed(1)} MB)`, "info");
          files = [z];
        } catch (e) {
          toast(`Couldn't pack the files (${errorText(e)}). Sending them one by one.`);
        }
      } else if (folders.length || picked.length > 10) {
        toast(`${(total / 1e6).toFixed(0)} MB is too much to zip in the browser (limit 250 MB): sending ${picked.length} files one by one.`, "info");
      }
      const keep = keepCloudRef.current;
      if (keep) {
        // Cloud slots: every file that would go up must fit, or nothing is sent.
        const want = files.filter((f) => f.size <= CLOUD_MAX_FILE).length;
        if (cloudFilesRef.current + want > CLOUD_MAX_FILES) {
          setCloudLimit(true);
          return;
        }
      }
      setCloudLimit(false);
      if (files.some((f) => f.size > CLOUD_MAX_FILE)) {
        toast("Large files go directly, one at a time per device: keep both devices open until they're delivered.", "info");
      }
      sendEach(files, { keepCloud: keep });
    },
    [sendEach],
  );
  const [dragging, setDragging] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const closeReport = useCallback(() => setReportOpen(false), []);
  const closeModal = useCallback(() => setModalOpen(false), []);

  const hasDevices = room.devices.length > 0;

  // Any upload or download moving now (P2P or cloud, in or out): keep the screen on until all are done.
  const transferring =
    Object.values(inbox.progress).some((p) => p.status === "active" || p.status === "connecting" || p.status === "queued" || (p.status === "sent" && p.dir === "in")) ||
    Object.values(inbox.saves).some((s) => s.status === "saving");
  useWakeLock(transferring);

  // Only mention reconnecting if it lasts (brief blips on returning to the tab are normal).
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (room.status === "open") return setOffline(false);
    const t = setTimeout(() => setOffline(true), 2500);
    return () => clearTimeout(t);
  }, [room.status]);

  // Catch drops anywhere in the window. Without preventDefault on dragover AND drop,
  // the browser opens the dropped file in a new tab.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
    };
    const onLeave = () => {
      if (--depth <= 0) {
        depth = 0;
        setDragging(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (e.dataTransfer?.files.length) void readDrop(e.dataTransfer).then(sendFiles, (err) => toast(`Couldn't read the dropped folder: ${errorText(err)}`));
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [sendFiles]);

  return (
    <div className="app">
      <Header
        selfName={room.self.name}
        ownTabs={room.ownTabs}
        devices={room.devices}
        onAddDevice={() => setModalOpen(true)}
        onRemove={room.removeDevice}
        onLeave={room.leaveRoom}
        onDisconnectAll={room.disconnectAll}
        onDestroy={() => void destroyAll()}
        selfHost={room.selfHost}
        hostId={room.hostId}
        destructAt={inbox.destructAt}
        onAutoDestruct={(min) => void inbox.setAutoDestruct(min)}
        links={inbox.links}
        transferring={transferring}
      />
      <main className="main">
        <Dropzone
          dragging={dragging}
          connected={hasDevices}
          keepCloud={keepCloud}
          onKeepCloud={setKeepCloud}
          cloudFiles={cloudFiles}
          cloudLimit={cloudLimit}
          onFiles={(files) => void sendFiles(files)}
          onText={(text) => inbox.sendText(text, { keepCloud })}
        />
        {transferring && (
          <p className="wake-hint" role="status">
            Keep this screen open until the transfer finishes
          </p>
        )}
        <Inbox
          items={visibleItems}
          urls={inbox.urls}
          blobOf={inbox.blobOf}
          progress={inbox.progress}
          saves={inbox.saves}
          selfId={room.self.deviceId}
          others={activeOthers(room.devices, room.self.deviceId)}
          onlineDevices={new Set(room.devices.filter((d) => d.online).map((d) => d.deviceId))}
          memberIds={room.status === "open" ? new Set(room.devices.map((d) => d.deviceId)) : null}
          canFetch={inbox.canFetch}
          senderLost={inbox.senderLost}
          onFetch={(id) => void inbox.fetchFile(id)}
          onRetry={inbox.retrySave}
          unreachable={new Set(inbox.unreachable)}
          onSendViaCloud={inbox.sendViaCloud}
          onDelete={(id) => undoable.remove([id], "Deleted on all devices")}
          onClearAll={() => undoable.remove(visibleItems.map((x) => x.id), `Cleared ${visibleItems.length} item${visibleItems.length === 1 ? "" : "s"} on all devices`)}
        />
        <About open={aboutOpen} onToggle={setAboutOpen} />
        <p className="footer muted small">
          This device: {room.self.name}
          {offline && " · reconnecting…"} ·{" "}
          {e2eAvailable ? (
            <span className="e2e" tabIndex={0} data-tip="Files and text in the cloud buffer are encrypted on this device (AES-GCM). Direct transfers use WebRTC's encryption.">
              <Lock size={11} aria-hidden /> End-to-end encrypted
            </span>
          ) : (
            <span className="e2e off" tabIndex={0} data-tip="This page isn't served over HTTPS, so the browser offers no Web Crypto. Cloud items from this device aren't encrypted. Use the https address.">
              Not encrypted on this page (http)
            </span>
          )}
          {inbox.unreadable > 0 &&
            ` · ${inbox.unreadable} encrypted item${inbox.unreadable > 1 ? "s" : ""} ${e2eAvailable ? "waiting for the room key (open PassBin on another paired device)" : "can't be read on an http page"}`} ·{" "}
          <button className="inline-link" onClick={() => { setAboutOpen(true); requestAnimationFrame(() => document.getElementById("how")?.scrollIntoView({ behavior: "smooth" })); }}>
            How it works
          </button>{" "}
          ·{" "}
          <button className="inline-link" onClick={() => setReportOpen(true)}>
            Report a problem
          </button>
        </p>
      </main>
      <Toasts />
      <TooltipLayer />
      {reportOpen && <ReportDialog devices={room.devices.length} onClose={closeReport} />}
      {modalOpen && (
        <AddDeviceModal
          roomId={room.roomId}
          online={room.status === "open"}
          selfName={room.self.name}
          ownTabs={room.ownTabs}
          devices={room.devices}
          pairing={room.pairing}
          error={room.error}
          joined={room.joined}
          onCreateCode={room.createCode}
          onJoin={room.pair}
          itemCount={visibleItems.length}
          onClose={closeModal}
        />
      )}
    </div>
  );
}

const INACTIVE_MS = 7 * 24 * 3600 * 1000;
/**
 * The other devices a file should reach, for the delivery badges: one entry per persistent device
 * id, never this device, and not devices unseen for 7 days (e.g. an old browser profile that was
 * never removed), so a stale roster entry can't keep "Delivered" from showing.
 */
function activeOthers(devices: { deviceId: string; name: string; online: boolean; lastSeen: number }[], selfId: string) {
  const seen = new Set<string>([selfId]);
  const out: { deviceId: string; name: string }[] = [];
  for (const d of devices) {
    if (seen.has(d.deviceId) || (!d.online && Date.now() - d.lastSeen > INACTIVE_MS)) continue;
    seen.add(d.deviceId);
    out.push({ deviceId: d.deviceId, name: d.name });
  }
  return out;
}
