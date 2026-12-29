# PassBin

Cross-device file sharing in the browser: [passbin.app](https://passbin.app).

Files, text and links go peer-to-peer over WebRTC DataChannels. A temporary encrypted cloud buffer (24 h) delivers
files up to 50 MB to devices that are offline or can't be reached directly. Everything that goes to the cloud buffer
is end-to-end encrypted in the browser (AES-GCM); the server only ever sees ciphertext.

## Run locally

```bash
npm install
npm run dev:server                   # signaling on ws://localhost:8787 + local cloud buffer on /api
cp apps/web/.env.example apps/web/.env
npm run dev:web                      # http://localhost:5173 and http://<LAN IP>:5173
```

Every browser starts in its own private room. To share with another device, click **Add device** and scan the QR
code from your phone (it opens `/join/<code>`), or choose "Join an existing room" on the other device and type the
6-digit code (valid 5 minutes, single use, rate-limited) or tap **Scan QR**. After pairing, both devices show the
same safety emoji; if they differ, someone is in the middle of the connection. Paired browsers stay paired; their
inbox history syncs as soon as they connect, and files are fetched from whichever paired device has them.

On `localhost`, the QR uses your machine's LAN IP (detected in `vite.config.ts`, override with `VITE_DEV_LAN_IP`),
so a phone on the same Wi-Fi can scan it. The web app reaches the signaling server through Vite's `/ws` proxy, so
only port 5173 needs to be reachable, over plain http on the LAN or through an https tunnel (other tunnel hosts: set
`ALLOWED_HOSTS`). Set `VITE_PUBLIC_URL` to force the QR base URL. The camera (Scan QR) and end-to-end encryption
need a secure context: `localhost` or https.

The inbox (texts, links, file metadata, and file contents up to 500 MB each) is kept in IndexedDB per browser and
synced between paired devices. Delete and Clear all apply to every paired device.

Server env: `PORT` (default 8787), `TRUST_PROXY=1` when deployed behind a proxy that sets `X-Forwarded-For`
(used for rate-limiting pairing attempts), `APP_ORIGINS` (see below).

The server opens `/ws` only for pages of its own origin. If you serve the web app from somewhere else, list that
origin in `APP_ORIGINS` (comma-separated; a Worker variable in production) and add the server to `connect-src` in
`apps/web/public/_headers`, which holds the security headers of the production app.

Image files show a small preview (click it for the whole picture). Each file is also recognized from its first bytes
(`apps/web/src/lib/filetype.ts`): the inbox names its type and adds a note when the contents don't match the extension.
Both run in the browser on files that are already on the device, and the note never blocks anything.

## Production

Production is one serverless Worker (`apps/worker`): it serves the built web app, runs signaling on `/ws`, and the
cloud buffer on `/api/*`, backed by object storage for file bytes. Everything is same-origin, so no env vars or CORS
setup are needed.

```bash
cp apps/worker/wrangler.example.jsonc apps/worker/wrangler.jsonc   # untracked: fill in your storage bucket
npm run deploy                                                     # builds apps/web, deploys the Worker
npm run dev:cf                                                     # or run the same setup locally, emulated
```

Keep deployment details (account, bucket, domains) in the untracked `wrangler.jsonc`, and secrets in the provider's
secret store or an untracked `.dev.vars` for local runs.

## Layout

- `packages/protocol` – message types shared by server and clients
- `packages/signal` – signaling logic (private rooms, 6-digit pairing codes, presence per tab, rotation, signal relay), shared by the Worker and the Node server
- `packages/cloud` – cloud buffer API (room state, HTTP handler), shared by the Worker and the Node server
- `apps/worker` – production Worker: web app, signaling (`/ws`) and cloud buffer (`/api`)
- `apps/server` – local dev server: signaling over `ws` and the same cloud API backed by a temp dir
- `apps/web/src/lib` – signaling client, WebRTC peer, end-to-end encryption, safety emoji, clipboard helpers
- `apps/web/src/hooks` – room and device identity, shared inbox and transfers, wake lock, undo
- `apps/web/src/components` – Header, Dropzone, Inbox, AddDeviceModal, QrScanner, PairingCheck

## License

PassBin is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).
