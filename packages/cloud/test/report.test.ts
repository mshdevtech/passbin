import { test } from "node:test";
import assert from "node:assert/strict";
import { handleReport, type ReportStore } from "../src/report";

function memStore() {
  const data = new Map<string, string>();
  const store: ReportStore = { get: async (k) => data.get(k) ?? null, put: async (k, v) => void data.set(k, v) };
  return { data, store };
}
const post = (body: unknown) => new Request("http://x/api/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const reports = (data: Map<string, string>) => [...data].filter(([k]) => k.startsWith("report:")).map(([, v]) => JSON.parse(v));

test("stores a report with only the allowed fields, never the IP", async () => {
  const { data, store } = memStore();
  const res = await handleReport(post({ message: "  Upload stuck at 99%  ", contact: "", diag: { version: "1.0.0", screen: 390, roomId: "secret", e2e: true } }), store, "203.0.113.7");
  assert.equal(res.status, 200);
  const [r] = reports(data);
  assert.equal(r.message, "Upload stuck at 99%");
  assert.deepEqual(r.diag, { version: "1.0.0", screen: 390, e2e: true }, "unknown diag keys are dropped");
  assert.equal(r.contact, undefined, "an empty contact isn't stored");
  assert.ok(![...data.keys(), ...data.values()].some((s) => s.includes("203.0.113.7")), "the IP is never stored");
});

test("rejects bad input and floods", async () => {
  const { data, store } = memStore();
  assert.equal((await handleReport(post({ message: "x" }), store, "a")).status, 400);
  assert.equal((await handleReport(post({ message: "y".repeat(2001) }), store, "a")).status, 400);
  assert.equal((await handleReport(post({ message: "ok ok", contact: "c".repeat(201) }), store, "a")).status, 400);
  assert.equal((await handleReport(new Request("http://x/api/report"), store, "a")).status, 405);
  assert.equal((await handleReport(post({ message: "no store" }), null, "a")).status, 503);
  for (let i = 0; i < 5; i++) assert.equal((await handleReport(post({ message: `report ${i}` }), store, "b")).status, 200);
  assert.equal((await handleReport(post({ message: "one more" }), store, "b")).status, 429, "6th report in an hour is refused");
  assert.equal((await handleReport(post({ message: "other client" }), store, "c")).status, 200, "other clients aren't affected");
  assert.equal(reports(data).length, 6);
});
