import { expect, it } from "vitest";
import { readToolHistory } from "../src/tool-history.js";

// Optional read-only check against a local Paperclip run with known tool activity.
// No tool data goes to Hindsight or test output.
const runId = process.env.PAPERCLIP_TEST_RUN_ID;
it.skipIf(!runId)("reads real Paperclip tool events in sequence", async () => {
  if (!runId || !/^[\w-]+$/.test(runId)) throw new Error("Invalid test run ID");
  const response = await fetch(`http://127.0.0.1:3100/api/heartbeat-runs/${runId}`, { redirect: "error" });
  expect(response.ok).toBe(true);
  const run = await response.json() as { companyId: string; agentId: string };
  const lines = await readToolHistory(3100, run.companyId, run.agentId, runId);
  expect(lines.length).toBeGreaterThan(0);
  let seq = 0;
  for (const line of lines) {
    const row = JSON.parse(line);
    expect(row.seq).toBeGreaterThan(seq);
    expect(row.eventType).toMatch(/^(tool\.execution|item)\.(started|completed)$/);
    seq = row.seq;
  }
}, 20_000);
