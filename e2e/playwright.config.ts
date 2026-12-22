import { defineConfig } from "playwright/test";

// Local only: every Playwright worker starts its own `wrangler dev` (see helpers.ts) with its own
// throwaway storage. Nothing here talks to a deployed PassBin.
export default defineConfig({
  testDir: ".",
  outputDir: "./.results/artifacts",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: Number(process.env.E2E_WORKERS ?? 3),
  fullyParallel: true,
  retries: 0,
  reporter: [["list"], ["json", { outputFile: "./.results/report.json" }]],
  use: {
    trace: "off",
    launchOptions: {
      // Containers and CI have no mDNS, which Chromium uses to hide host ICE candidates.
      args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
    },
  },
});
