import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Cloud, Copy, Download, ImageIcon, Lock, Trash2, TriangleAlert } from "lucide-react";
import { QUOTA_MB, type CloudSave, type InboxItem, type NetPath, type Progress } from "../hooks/useInbox";
import { canCopyImage, copyImage, copyOrWarn, isLink, urlParts } from "../lib/clipboard";
import { toast } from "../lib/toast";
import { highlight, looksLikeCode } from "../lib/code";
import { CLOUD_MAX_FILE, CLOUD_MAX_TEXT, CLOUD_TTL_MS } from "@passbin/protocol";
import { cloudEnabled } from "../lib/cloud";
import { useFileInfo } from "../hooks/useFileInfo";
import type { FileKind } from "../lib/filetype";
import { ImagePreview } from "./ImagePreview";

/** 12 B, 1.5 KB, 340 KB, 4.2 MB, 1.25 GB (1 KB = 1024 B). */
export const fmt = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
      : n < 1024 ** 3
        ? `${(n / 1024 ** 2).toFixed(1)} MB`
        : `${(n / 1024 ** 3).toFixed(2)} GB`;
const time = (t: number) => {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
};

const speed = (bps: number) => (bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} MB/s` : `${Math.max(1, Math.round(bps / 1e3))} KB/s`);
const PATHS: Record<NetPath, { label: string; tip: string }> = {
  lan: { label: "Direct LAN", tip: "Peer-to-peer inside your local network (host candidates)" },
  wan: { label: "Direct WAN", tip: "Peer-to-peer across the internet, through NAT (STUN, srflx/prflx)" },
  relay: { label: "Relayed", tip: "Through a TURN relay server" },
};

const KIND_ICON: Record<FileKind, string> = {
  image: "🖼️", video: "🎬", audio: "🎵", archive: "📦", program: "⚙️", document: "📄", text: "📄", font: "📄", other: "📄",
};

type Props = {
  items: InboxItem[];
  urls: Record<string, string>;
  /** The bytes behind an entry of `urls`. */
  blobOf: (id: string) => Blob | undefined;
  progress: Record<string, Progress>;
  saves: Record<string, CloudSave>;
  selfId: string;
  /** The other devices of the room (online or not), for delivery states. */
  others: { deviceId: string; name: string }[];
  onlineDevices: Set<string>;
  /** Every device still in the room (online or not): a sender missing from it has left. */
  memberIds: Set<string> | null; // null until the room's roster is known (offline / connecting)
  canFetch: (id: string) => boolean;
  /** The sender is connected but no longer has the bytes. */
  senderLost: (id: string) => boolean;
  onFetch: (id: string) => void;
  onRetry: (id: string) => void;
  /** Online devices this one has had no direct link to for a while (no TURN path, strict NAT). */
  unreachable: Set<string>;
  onSendViaCloud: (id: string) => void;
  onDelete: (id: string) => void;
  onClearAll: () => void;
};

type Filter = "all" | "file" | "text";

export function Inbox({ items, urls, blobOf, progress, saves, selfId, others, onlineDevices, memberIds, canFetch, senderLost, onFetch, onRetry, unreachable, onSendViaCloud, onDelete, onClearAll }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => {
    if (!items.length) setConfirmClear(false);
  }, [items.length]);
  const files = items.filter((x) => x.kind === "file").length;
  // Filters only appear once there's something to filter: a few items of both kinds.
  const showFilters = items.length >= 4 && files > 0 && files < items.length;
  const shown = showFilters && filter !== "all" ? items.filter((x) => x.kind === filter) : items;
  return (
    <section className="inbox">
      <div className="inbox-head">
        <h2>Inbox</h2>
        {showFilters && (
          <div className="filters" role="tablist" aria-label="Show">
            {([["all", "All", items.length], ["file", "Files", files], ["text", "Text / Code", items.length - files]] as const).map(([k, label, n]) => (
              <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
                {label} <span className="count">{n}</span>
              </button>
            ))}
          </div>
        )}
        {items.length > 0 && !confirmClear && (
          <button className="btn ghost small" onClick={() => setConfirmClear(true)} data-tip="Deletes every item on all devices & cloud">
            Clear all
          </button>
        )}
      </div>
      {confirmClear && (
        <div className="clear-confirm" role="alertdialog" aria-label="Clear all">
          <p>
            Delete all {items.length} item{items.length === 1 ? "" : "s"} on every device in this room and in the cloud?
          </p>
          <div className="menu-confirm-actions">
            <button className="btn small" onClick={() => setConfirmClear(false)} autoFocus>
              Cancel
            </button>
            <button
              className="btn small danger"
              onClick={() => {
                setConfirmClear(false);
                onClearAll();
              }}
            >
              Delete all
            </button>
          </div>
        </div>
      )}
      {items.length === 0 && <p className="empty">Files, text and links shared in this room show up here.</p>}
      <ul>
        {shown.map((it) => (
          <Row
            key={it.id}
            item={it}
            url={urls[it.id]}
            blob={urls[it.id] ? blobOf(it.id) : undefined}
            progress={progress[it.id]}
            save={saves[it.id]}
            mine={it.origin === selfId}
            others={others}
            senderOnline={onlineDevices.has(it.origin)}
            senderLeft={!!memberIds && it.origin !== selfId && !memberIds.has(it.origin)}
            senderLost={senderLost(it.id)}
            fetchable={canFetch(it.id)}
            onFetch={() => onFetch(it.id)}
            onRetry={() => onRetry(it.id)}
            unreachable={others.filter((d) => unreachable.has(d.deviceId))}
            onSendViaCloud={() => onSendViaCloud(it.id)}
            onDelete={() => onDelete(it.id)}
          />
        ))}
      </ul>
    </section>
  );
}

type RowProps = {
  item: InboxItem;
  url?: string;
  blob?: Blob;
  progress?: Progress;
  save?: CloudSave;
  mine: boolean;
  others: { deviceId: string; name: string }[];
  senderOnline: boolean;
  senderLeft: boolean;
  senderLost: boolean;
  fetchable: boolean;
  onFetch: () => void;
  onRetry: () => void;
  unreachable: { deviceId: string; name: string }[];
  onSendViaCloud: () => void;
  onDelete: () => void;
};

function Row({ item: it, url, blob, progress: p, save, mine, others, senderOnline, senderLeft, senderLost, fetchable, onFetch, onRetry, unreachable, onSendViaCloud, onDelete }: RowProps) {
  const [copied, setCopied] = useState(false);
  const [wantSave, setWantSave] = useState(false);
  const link = it.kind === "text" && isLink(it.text ?? "");
  const busy = p && (p.status === "active" || p.status === "connecting" || (p.status === "waiting" && p.via === "cloud") || (p.status === "sent" && p.dir === "in"));
  const pct = p?.size ? Math.round((p.bytes / p.size) * 100) : 0;
  const cloudUntil = it.kind === "file" && it.cloudUntil && it.cloudUntil > Date.now() ? it.cloudUntil : 0;
  const cloud = p?.via === "cloud";
  const saving = save?.status === "saving" ? save : null;
  const savePct = saving?.size ? Math.round((saving.bytes / saving.size) * 100) : 0;
  // My P2P-only item that a device can't get: it's online, but no direct link comes up.
  const inCloud = !!cloudUntil || (it.kind !== "file" && !!it.keepCloud);
  const stuckFor = mine && !inCloud && !saving ? unreachable.filter((d) => !it.deliveredTo?.includes(d.deviceId)) : [];
  const cloudable = cloudEnabled && it.size <= (it.kind === "file" ? CLOUD_MAX_FILE : CLOUD_MAX_TEXT);

  // A file fetched from a peer on click is saved as soon as its bytes arrive.
  useEffect(() => {
    if (!wantSave || !url) return;
    setWantSave(false);
    const a = document.createElement("a");
    a.href = url;
    a.download = it.name;
    a.click();
  }, [wantSave, url, it.name]);

  const copy = async () => {
    if (!(await copyOrWarn(it.text ?? ""))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const { info, thumb } = useFileInfo(it.kind === "file" ? it.name : null, blob);
  // The contents decide once they are known; the declared type only follows the extension.
  const image = it.kind === "file" && (info?.checked ? !!info.imageMime : /^image\//.test(it.mime ?? ""));
  const copyImg = async () => {
    if (!url) return;
    try {
      await copyImage(url, info?.imageMime ?? it.mime);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      toast(
        canCopyImage()
          ? `Couldn't copy the image (${e instanceof Error ? e.message : "blocked by the browser"}). Use Download instead.`
          : "This browser can't copy images to the clipboard. Use Download instead.",
      );
    }
  };

  return (
    <li className="item">
      {thumb && blob && info?.imageMime ? (
        <ImagePreview thumb={thumb} blob={blob} mime={info.imageMime} name={it.name} />
      ) : (
        <div className="item-icon">{it.kind === "file" ? KIND_ICON[info?.kind ?? "other"] : link ? "🔗" : "📝"}</div>
      )}
      <div className="item-body">
        {it.kind === "file" ? (
          <div className="item-title">{it.name}</div>
        ) : link ? (
          <a className="item-title link" href={it.text} target="_blank" rel="noreferrer noopener">
            {urlParts(it.text ?? "").map((part, i) => (
              <Fragment key={i}>
                {i > 0 && <wbr />}
                {part}
              </Fragment>
            ))}
          </a>
        ) : (
          <LongText text={it.text ?? ""} code={it.format === "code" || looksLikeCode(it.text ?? "")} />
        )}
        {info?.warning && (
          <p className="type-warning">
            <TriangleAlert size={14} strokeWidth={2.2} aria-hidden />
            <span>{info.warning}</span>
          </p>
        )}
        {/* Status line: badge and transfer details at full width, so nothing is squeezed on phones. */}
        <div className="item-meta">
          <StatusBadge item={it} mine={mine} others={others} hasLocal={!!url} cloudUntil={cloudUntil} save={save} fetchable={fetchable} progress={p} senderOnline={senderOnline} senderLeft={senderLeft} senderLost={senderLost} />
          {p?.status === "connecting" && <span>{p.dir === "out" ? "Connecting…" : cloud ? "Downloading from the cloud…" : "Requesting…"}</span>}
          {p?.status === "active" && (
            <span>{p.dir === "out" ? (cloud ? "Uploading to the cloud" : "Sending") : cloud ? "Downloading from the cloud" : "Receiving"}</span>
          )}
          {p?.status === "active" && p.rate ? <span className="rate">{speed(p.rate)}</span> : null}
          {p?.status === "active" && !cloud && p.path && (
            <span className="path" tabIndex={0} data-tip-placement="bottom" data-tip={`${PATHS[p.path].tip}${p.pathDetail ? ` (${p.pathDetail})` : ""}`}>
              {PATHS[p.path].label}
            </span>
          )}
          {p?.status === "waiting" && <span>{cloud ? "Queued for download" : p.error}</span>}
          {p?.status === "queued" && p.dir === "in" && <span>Next in line: the sender is finishing another file</span>}
          {p?.status === "sent" && p.dir === "in" && <span>Saving on this device</span>}
          {p?.status === "failed" && <span className="error">Failed{p.error ? `: ${p.error}` : ""}</span>}
          {stuckFor.length > 0 && (
            <span className="error">
              Can't connect directly to {stuckFor.map((d) => d.name).join(", ")}
              {cloudable ? ". Send it via the cloud instead." : ": too large for the 50 MB cloud buffer. Check that both are on the same Wi-Fi, with no VPN or guest network."}
            </span>
          )}
        </div>
        {busy && it.kind === "file" && (
          <div className="progress">
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
        {saving && (
          <div className="progress thin" aria-label="Saving to the cloud">
            <div style={{ width: `${savePct}%` }} />
          </div>
        )}
        {/* Bottom row: sender, size and time on the left; icon actions on the right. */}
        <div className="item-foot">
          <div className="item-facts">
            <span>{mine ? "from this device" : `from ${it.from}`}</span>
            {info?.label && <span className="file-type">{info.label}</span>}
            {it.kind === "file" && <span className="size">{busy ? `${fmt(p.bytes)} / ${fmt(it.size)}` : fmt(it.size)}</span>}
            <span>{time(it.at)}</span>
          </div>
          <div className="item-actions">
            {stuckFor.length > 0 && cloudable && (
              <button className="btn small" onClick={onSendViaCloud}>
                Send via cloud
              </button>
            )}
            {(save?.status === "failed" || save?.status === "quota") && (
              <button className="btn small" onClick={onRetry}>
                Retry
              </button>
            )}
            {image && url && (
              <button className={`act${copied ? " done" : ""}`} onClick={() => void copyImg()} aria-label={copied ? "Image copied" : "Copy image"} title={copied ? "Image copied" : "Copy image"}>
                {copied ? <Check size={17} /> : <ImageIcon size={17} />}
              </button>
            )}
            {it.kind === "file" &&
              (url ? (
                <a className="act" href={url} download={it.name} aria-label={`Download ${it.name}`} title="Download">
                  <Download size={17} />
                </a>
              ) : fetchable || (busy && p.dir === "in") ? (
                <button
                  className="act"
                  onClick={() => {
                    setWantSave(true);
                    onFetch();
                  }}
                  disabled={busy && p.dir === "in"}
                  aria-label={busy && p.dir === "in" ? "Downloading" : `Download ${it.name}`}
                  title={busy && p.dir === "in" ? "Downloading…" : "Download"}
                >
                  <Download size={17} />
                </button>
              ) : (
                <button
                  className="act"
                  disabled
                  aria-label={`Download unavailable: ${unavailableReason(it, mine, senderOnline, senderLeft, senderLost)}`}
                  title={unavailableReason(it, mine, senderOnline, senderLeft, senderLost)}
                >
                  <Download size={17} />
                </button>
              ))}
            {it.kind === "text" && (
              <button className={`act${copied ? " done" : ""}`} onClick={copy} aria-label={copied ? "Copied" : "Copy"} title={copied ? "Copied" : "Copy"}>
                {copied ? <Check size={17} /> : <Copy size={17} />}
              </button>
            )}
            <button className="act ghost" onClick={onDelete} aria-label="Delete from all devices and the cloud" title="Delete from all devices & cloud">
              <Trash2 size={17} />
            </button>
          </div>
        </div>
      </div>
    </li>
  );
}

function unavailableReason(it: InboxItem, mine: boolean, senderOnline: boolean, senderLeft: boolean, senderLost: boolean) {
  if (mine) return "This device no longer has the file's bytes (larger than 500 MB, or storage was cleared). Send it again to share it.";
  if (senderLost) return `${it.from} is online but no longer has this file.`;
  if (senderOnline) return `${it.from} is online; the direct connection is being set up again.`;
  if (senderLeft) return `${it.from} left the room. Download becomes available if another device that has this file comes online.`;
  if (it.kind === "file" && it.size > 50 * 1024 * 1024) {
    return `Files over 50 MB only move directly. Download becomes available when ${it.from}, or another device that has this file, is online.`;
  }
  return `Download becomes available when ${it.from}, or another device that has this file, is online.`;
}

type BadgeProps = {
  item: InboxItem;
  mine: boolean;
  others: { deviceId: string; name: string }[];
  hasLocal: boolean;
  cloudUntil: number;
  save?: CloudSave;
  fetchable: boolean;
  progress?: Progress;
  senderOnline?: boolean;
  senderLeft?: boolean;
  senderLost?: boolean;
};

/**
 * One status badge per item, saying where its bytes are and whether it's safe to close the tab:
 * cloud copy, upload in progress, P2P delivery (from file-delivered ACKs), or saved here.
 */
function StatusBadge({ item: it, mine, others, hasLocal, cloudUntil, save, fetchable, progress: p, senderOnline, senderLeft, senderLost }: BadgeProps) {
  const badge = (cls: string, text: string, tip: string, icon?: "cloud" | "lock") => (
    <span className={`badge ${cls}`} tabIndex={0} data-tip={tip} data-tip-placement="bottom">
      {icon === "cloud" ? <Cloud size={12} strokeWidth={2.4} aria-hidden /> : icon === "lock" ? <Lock size={12} strokeWidth={2.4} aria-hidden /> : null}
      {text}
    </span>
  );
  // P2P only: too big for the cloud, or sent without "Keep in cloud".
  const big = it.kind === "file" && (it.size > CLOUD_MAX_FILE || !it.keepCloud);
  if (it.kind === "file" && !mine && p?.dir === "in" && p.via !== "cloud") {
    if (p.status === "sent" && hasLocal) return badge("saving", "Saving on this device…", "Writing the file to this device's storage — keep this tab open a moment", "lock");
    if (p.status === "queued") return badge("p2p", "Queued", `${it.from} will send this right after the file in progress — keep both devices open`, "lock");
    if (p.status === "active") return badge("saving", `Receiving ${p.size ? Math.round((p.bytes / p.size) * 100) : 0}%`, "Coming directly over an encrypted P2P connection", "lock");
    if (p.status === "failed") return badge("warn", "Not saved", p.error ?? "Couldn't save the file on this device", "lock");
  }
  if (it.kind === "file" && !mine && hasLocal) return badge("cloud", "Saved on this device", "This device has the whole file. It doesn't need the sender any more.", "lock");
  if (cloudUntil) {
    return badge("cloud", "Saved · 24h", `Stored in cloud buffer for 24h (until ${new Date(cloudUntil).toLocaleString([], { hour: "2-digit", minute: "2-digit", month: "short", day: "numeric" })}) — safe to close tab`, "cloud");
  }
  if (it.kind !== "file") {
    // Texts sent with "Keep in cloud" (up to 16 KB) stay encrypted in the cloud buffer for 24 h;
    // all others go P2P only and get delivery badges like files.
    if (it.keepCloud && (it.text?.length ?? 0) <= CLOUD_MAX_TEXT && it.at > Date.now() - CLOUD_TTL_MS) {
      return badge("cloud", "Saved · 24h", "Kept end-to-end encrypted in the cloud buffer for 24h, so offline devices get it too", "cloud");
    }
    if (!mine) return badge("p2p", "Received directly", "Received directly from a paired device over an encrypted connection (not stored in the cloud)", "lock");
    const got = others.filter((d) => it.deliveredTo?.includes(d.deviceId));
    if (others.length && got.length === others.length) {
      return badge("cloud", others.length === 1 ? `Delivered to ${others[0]!.name}` : "Delivered to all", "Received by all paired devices — safe to close tab", "lock");
    }
    if (got.length) return badge("partial", `Delivered ${got.length}/${others.length}`, `Received by ${got.map((d) => d.name).join(", ")}. The others get it when they connect while this tab is open.`, "lock");
    if (!others.length) return badge("p2p", "P2P only · Waiting for a device", WAITING_TIP, "lock");
    return badge("partial", "P2P only · Keep this tab open", "Not in the cloud (Keep in cloud was off): paired devices get it directly when they connect while this tab is open", "lock");
  }
  if (mine && p?.dir === "out" && p.via !== "cloud" && p.status === "queued") {
    return badge("p2p", "Queued", "Waiting for the transfer before it to finish (one at a time per device) — keep both devices open", "lock");
  }
  if (mine && p?.dir === "out" && p.via !== "cloud" && p.status === "active" && !cloudUntil) {
    return badge("saving", `Sending ${p.size ? Math.round((p.bytes / p.size) * 100) : 0}%`, "Sending directly over an encrypted P2P connection — keep both devices open", "lock");
  }
  if (save?.status === "saving") {
    const pct = save.size ? Math.round((save.bytes / save.size) * 100) : 0;
    return badge("saving", `Saving… ${pct}%`, "Encrypting and uploading to the cloud buffer — keep this tab open until it says Saved · 24h", "cloud");
  }
  if (mine) {
    const got = others.filter((d) => it.deliveredTo?.includes(d.deviceId));
    const missing = others.filter((d) => !it.deliveredTo?.includes(d.deviceId));
    if (others.length && !missing.length) {
      return badge(
        "cloud",
        others.length === 1 ? `Delivered to ${others[0]!.name}` : "Delivered to all",
        "Received by all paired devices — safe to close tab",
        "lock",
      );
    }
    if (got.length) {
      return badge(
        "partial",
        `Delivered ${got.length}/${others.length}`,
        `Received by ${got.map((d) => d.name).join(", ")}. Still waiting for ${missing.map((d) => d.name).join(", ")} — keep this tab open.`,
        "lock",
      );
    }
    if (save?.status === "quota") {
      return badge("warn", `Room cloud limit reached (${QUOTA_MB} MB) · P2P only`, "The room's cloud storage is full, so this file only moves directly — keep sender open until delivered. Delete items to free space, then Retry.");
    }
    if (save?.status === "failed") return badge("warn", "Cloud save failed", `${save.error} — keep this tab open until it's delivered, or Retry.`);
    if (p?.dir === "out" && p.status === "sent") {
      return badge("p2p", `Sent · saving on ${missing.map((d) => d.name.split(" · ")[0]).join(", ") || "device"}…`, "All bytes went out; the other device is writing it to its storage — keep this tab open until it says Delivered", "lock");
    }
    if (big && !others.length) return badge("p2p", "P2P only · Waiting for a device", WAITING_TIP, "lock");
    if (big) return badge("partial", it.size > CLOUD_MAX_FILE ? "Over 50 MB · P2P only · Keep this tab open" : "P2P only · Keep this tab open", it.size > CLOUD_MAX_FILE ? "Larger than the 50 MB cloud buffer: sent directly only, so devices that are offline now won't receive it. Keep this tab open until it's delivered." : "Sent directly (Keep in cloud was off) — keep this tab open until it's delivered", "lock");
    return badge("p2p", "Direct P2P", "Goes directly to your paired devices");
  }
  if (big || !fetchable) {
    return fetchable
      ? badge("p2p", "P2P only · Ready", "A device that has this file is online — Download gets it directly over an encrypted connection", "lock")
      : senderLost
        ? badge("warn", "Sender no longer has it", `${it.from} is online but no longer has this file. Ask for it to be sent again.`)
        : senderOnline
        ? badge("p2p", "Connecting…", `${it.from} is online; the direct connection is being set up again`, "lock")
        : senderLeft
          ? badge("warn", "Sender left the room", `${it.from} left this room, and no cloud copy or other online device has this file.`)
          : badge("warn", "Sender offline", "No cloud copy, and no device that has this file is online. It becomes available when one comes back.");
  }
  return badge("p2p", "Direct P2P", "Download gets it from a paired device that's online");
}

const WAITING_TIP = "No other device is in this room yet. Pair one with Add device: it gets this directly while this tab is open.";

const COLLAPSE_PX = 180;

/** Text or code; long ones are cut at COLLAPSE_PX with a Show more toggle. */
function LongText({ text, code }: { text: string; code: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (ref.current) setLong(ref.current.scrollHeight > COLLAPSE_PX + 24);
  }, [text, code]);
  const cut = long && !open;
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    if (!code) return setHtml(null);
    let alive = true;
    highlight(text).then((h) => alive && setHtml(h), () => {});
    return () => {
      alive = false;
    };
  }, [text, code]);
  return (
    <>
      <div ref={ref} className={`item-title text${code ? " is-code" : ""}${cut ? " cut" : ""}`} style={cut ? { maxHeight: COLLAPSE_PX } : undefined}>
        {code ? <pre>{html !== null ? <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}</pre> : text}
      </div>
      {long && (
        <button className="show-more" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}
