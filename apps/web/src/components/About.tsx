import { CLOUD_MAX_FILE } from "@passbin/protocol";

const MB = CLOUD_MAX_FILE / 1024 / 1024;
const paste = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘V" : "Ctrl+V";

/** "How PassBin works": collapsed below the inbox, so the workspace stays clean. */
export function About({ open, onToggle }: { open: boolean; onToggle: (open: boolean) => void }) {
  return (
    <details id="how" className="about" open={open} onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>How PassBin works</summary>
      <div className="about-body">
        <p>
          <strong>A zero-install inbox for your own devices.</strong> Move files, links and code snippets between your phone and
          computers, without an app, an account, or sending things to yourself in a messenger.
        </p>
        <h3>3 steps</h3>
        <ol>
          <li>
            <strong>Pair</strong> with <em>Add device</em>: scan the QR code or type the 6-digit code.
          </li>
          <li>
            <strong>Drop</strong> files or folders, paste a screenshot, or send text and code.
          </li>
          <li>
            <strong>Grab</strong> it on any paired device.
          </li>
        </ol>
        <h3>What it does</h3>
        <ul>
          <li>
            <strong>Direct by default:</strong> files go straight to your online devices over P2P. Tick{" "}
            <strong>Keep in cloud</strong> to also keep files up to {MB} MB in the encrypted cloud buffer for{" "}
            <strong>24 hours</strong> (10 files per room), so devices that are offline now can get them later.
          </li>
          <li>
            <strong>Bulk transfers:</strong> dropping a folder or <strong>more than 10 files</strong> (up to 250 MB) packs them
            into a single .zip in your browser.
          </li>
          <li>
            <strong>Large files:</strong> multi-GB files stream <strong>directly, one at a time over P2P</strong>, with no fixed
            size limit. Keep both devices open until they're delivered.
          </li>
          <li>
            <strong>Previews &amp; file check:</strong> images show a preview, and a file whose contents don't match its
            extension gets a quiet note. Both happen on your device.
          </li>
          <li>
            <strong>Smart text &amp; clipboard:</strong> code is detected and highlighted automatically, one-click Copy, and{" "}
            <strong>{paste}</strong> pastes screenshots and files straight into the inbox.
          </li>
          <li>
            <strong>Privacy &amp; cleanup:</strong> end-to-end encryption (AES-GCM, keys never leave your devices), a direct
            encrypted WebRTC connection for P2P, and automatic deletion after 24 hours. The clock in the header destroys the
            whole room after 10 minutes to 1 hour, and <em>Destroy &amp; clear all</em> (devices menu) does it right away, on
            every device.
          </li>
        </ul>
      </div>
    </details>
  );
}
