import { useEffect, useRef, useState } from "react";
import { CameraOff, RotateCcw } from "lucide-react";

type Props = {
  /** A QR code was read. Return true to stop (it was a PassBin link), false to keep scanning. */
  onResult: (text: string) => boolean;
};

type State = "starting" | "scanning" | "denied" | "no-camera" | "insecure" | "error";

const MESSAGES: Record<Exclude<State, "starting" | "scanning">, string> = {
  denied: "Camera access is blocked — enter the code or paste a link below",
  "no-camera": "Camera unavailable — enter the code or paste a link below",
  insecure: "The camera needs the https address — enter the code or paste a link below",
  error: "Camera unavailable — enter the code or paste a link below",
};

const SCAN_EVERY_MS = 120;
const MAX_SIDE = 640; // decode a downscaled frame: plenty for a QR code, cheap on phones

/**
 * Live camera view that reads QR codes (jsQR, loaded on first use). Starts on mount, prefers the
 * rear camera, and releases the camera when a code is accepted, when the tab is hidden (it starts
 * again on return), and on unmount (leaving Join, closing the modal). If there is no camera, or
 * access is blocked, it shows a compact note with Retry camera; the code input stays usable.
 */
export function QrScanner({ onResult }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<State>("starting");
  const [miss, setMiss] = useState(false); // read a QR code that isn't a PassBin link
  const [attempt, setAttempt] = useState(0);
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    if (!visible) return; // hidden tab: no camera (the cleanup below already released it)
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let missTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(missTimer);
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      if (video.current) video.current.srcObject = null;
    };

    setState("starting");
    (async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return setState("insecure");
      try {
        const [s, { default: jsQR }] = await Promise.all([
          navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false }),
          import("jsqr"),
        ]);
        if (stopped) return s.getTracks().forEach((t) => t.stop()); // left Join while the prompt was up
        stream = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play().catch(() => {});
        setState("scanning");
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        const tick = () => {
          if (stopped) return;
          if (v.readyState >= v.HAVE_ENOUGH_DATA && v.videoWidth) {
            const scale = Math.min(1, MAX_SIDE / Math.max(v.videoWidth, v.videoHeight));
            canvas.width = Math.round(v.videoWidth * scale);
            canvas.height = Math.round(v.videoHeight * scale);
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
            if (hit?.data) {
              if (onResultRef.current(hit.data)) return stop();
              setMiss(true);
              clearTimeout(missTimer);
              missTimer = setTimeout(() => setMiss(false), 2500);
            }
          }
          timer = setTimeout(tick, SCAN_EVERY_MS);
        };
        tick();
      } catch (e) {
        if (stopped) return;
        const name = (e as DOMException)?.name;
        setState(name === "NotAllowedError" || name === "SecurityError" ? "denied" : name === "NotFoundError" || name === "OverconstrainedError" ? "no-camera" : "error");
      }
    })();
    return stop;
  }, [attempt, visible]);

  if (state !== "starting" && state !== "scanning") {
    return (
      <div className="scanner-off" role="status">
        <CameraOff size={16} aria-hidden />
        <span>{MESSAGES[state]}</span>
        {state !== "insecure" && (
          <button type="button" className="btn small" onClick={() => setAttempt((n) => n + 1)}>
            <RotateCcw size={13} aria-hidden /> Retry camera
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="scanner-view">
      <video ref={video} autoPlay muted playsInline aria-label="Camera view for scanning the QR code" />
      <div className="scanner-frame" aria-hidden />
      <p className="scanner-status" role="status">
        {state === "starting" ? "Starting the camera… allow access if asked" : miss ? "That QR code isn't a PassBin link" : "Point the camera at the QR code on your other device"}
      </p>
    </div>
  );
}
