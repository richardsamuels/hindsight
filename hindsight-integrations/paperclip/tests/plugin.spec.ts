/**
 * Tests for paperclip-plugin-hindsight.
 *
 * Uses @paperclipai/plugin-sdk's createTestHarness to simulate the Paperclip
 * host environment without requiring a running Paperclip instance.
 *
 * Hindsight API calls are intercepted via global fetch mocking.
 */

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, HindsightClient } from "../src/client.js";

// ---------------------------------------------------------------------------
// Fetch mock helpers
// ---------------------------------------------------------------------------

function mockFetch(responses: Array<{ url: string | RegExp; body: unknown; status?: number }>) {
  return vi.fn(async (url: string) => {
    const match = responses.find((r) =>
      typeof r.url === "string" ? url.includes(r.url) : r.url.test(url)
    );
    if (!match) {
      return new Response(JSON.stringify({ error: "unmatched url" }), { status: 404 });
    }
    return new Response(JSON.stringify(match.body), {
      status: match.status ?? 200,
    });
  });
}

// ---------------------------------------------------------------------------
// Harness setup
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  hindsightApiUrl: "http://localhost:8888",
  bankGranularity: ["company", "agent"],
  recallBudget: "mid",
  autoRetain: true,
};

function buildHarness(config: Record<string, unknown> = DEFAULT_CONFIG) {
  return createTestHarness({
    manifest,
    config,
    capabilities: [...manifest.capabilities, "issues.create", "issue.comments.create"],
  });
}

async function setupPlugin(harness: ReturnType<typeof buildHarness>) {
  await plugin.definition.setup(harness.ctx);
}

async function seedIssue(
  harness: ReturnType<typeof buildHarness>,
  opts: { companyId: string; title: string; description?: string; assigneeAgentId?: string }
) {
  return harness.ctx.issues.create({
    companyId: opts.companyId,
    title: opts.title,
    description: opts.description,
    assigneeAgentId: opts.assigneeAgentId,
  });
}

// ---------------------------------------------------------------------------
// Bank ID derivation
// ---------------------------------------------------------------------------

describe("bank ID derivation", () => {
  it("default: company + agent", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1" },
        { bankGranularity: ["company", "agent"] }
      )
    ).toBe("paperclip::co-1::ag-1");
  });

  it("company only", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId({ companyId: "co-1", agentId: "ag-1" }, { bankGranularity: ["company"] })
    ).toBe("paperclip::co-1");
  });

  it("agent only", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId({ companyId: "co-1", agentId: "ag-1" }, { bankGranularity: ["agent"] })
    ).toBe("paperclip::ag-1");
  });

  it("company + agent + user", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1", userId: "alice@acme.com" },
        { bankGranularity: ["company", "agent", "user"] }
      )
    ).toBe("paperclip::co-1::ag-1::user::alice@acme.com");
  });

  it("user granularity without userId falls back to company+agent", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1" },
        { bankGranularity: ["company", "agent", "user"] }
      )
    ).toBe("paperclip::co-1::ag-1");
  });

  it("static bankId overrides derivation when dynamicBankId is not true", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1" },
        { bankId: "spool-farm", bankGranularity: ["company", "agent"] }
      )
    ).toBe("spool-farm");
  });

  it("static bankId is trimmed", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId({ companyId: "co-1", agentId: "ag-1" }, { bankId: "  shared-bank  " })
    ).toBe("shared-bank");
  });

  it("empty/whitespace bankId falls through to dynamic derivation", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1" },
        { bankId: "   ", bankGranularity: ["company", "agent"] }
      )
    ).toBe("paperclip::co-1::ag-1");
  });

  it("dynamicBankId=true ignores static bankId", async () => {
    const { deriveBankId } = await import("../src/bank.js");
    expect(
      deriveBankId(
        { companyId: "co-1", agentId: "ag-1" },
        { bankId: "spool-farm", dynamicBankId: true, bankGranularity: ["company", "agent"] }
      )
    ).toBe("paperclip::co-1::ag-1");
  });
});

// ---------------------------------------------------------------------------
// extractUserFromIssue
// ---------------------------------------------------------------------------

describe("extractUserFromIssue", () => {
  it("extracts email from originId", async () => {
    const { extractUserFromIssue } = await import("../src/bank.js");
    expect(extractUserFromIssue({ originId: "slack::alice@acme.com" })).toBe("alice@acme.com");
  });

  it("prefers creatorEmail over originId", async () => {
    const { extractUserFromIssue } = await import("../src/bank.js");
    expect(
      extractUserFromIssue({
        creatorEmail: "bob@acme.com",
        originId: "slack::alice@acme.com",
      })
    ).toBe("bob@acme.com");
  });

  it("returns undefined when no email found", async () => {
    const { extractUserFromIssue } = await import("../src/bank.js");
    expect(extractUserFromIssue({ originId: "slack::channel-123" })).toBeUndefined();
  });

  it("returns undefined when issue has no originId or creatorEmail", async () => {
    const { extractUserFromIssue } = await import("../src/bank.js");
    expect(extractUserFromIssue({})).toBeUndefined();
  });

  it("handles multi-segment originId", async () => {
    const { extractUserFromIssue } = await import("../src/bank.js");
    expect(extractUserFromIssue({ originId: "zendesk::org-42::ticket-7::user@corp.io" })).toBe(
      "user@corp.io"
    );
  });
});

// ---------------------------------------------------------------------------
// agent.run.started — recall
// ---------------------------------------------------------------------------

describe("agent.run.started", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = mockFetch([
      { url: /recall/, body: { results: [{ text: "User prefers TypeScript" }] } },
    ]);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches the issue, calls recall, and caches memories in plugin state", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Refactor auth module",
      description: "Migrate to JWT",
    });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    const recallCall = fetchMock.mock.calls.find(([url]: [string]) => url.includes("recall"));
    expect(recallCall).toBeDefined();
    expect(recallCall?.[0]).toContain("paperclip%3A%3Aco-1%3A%3Aag-1");
    expect(recallCall?.[1]?.headers["User-Agent"]).toMatch(/^hindsight-paperclip\/\d+\.\d+\.\d+$/);

    const recallBody = JSON.parse(recallCall?.[1]?.body as string) as { query: string };
    expect(recallBody.query).toContain("Refactor auth module");
    expect(recallBody.query).toContain("Migrate to JWT");

    const state = harness.getState({
      scopeKind: "run",
      scopeId: "run-1",
      stateKey: "recalled-memories",
    });
    expect(state).toContain("TypeScript");
  });

  it("uses user-scoped bank ID when bankGranularity includes 'user'", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      bankGranularity: ["company", "agent", "user"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Fix user-specific bug",
      description: "Details here",
    });
    // Simulate originId with user email (set via harness internals)
    (issue as Record<string, unknown>).originId = "slack::alice@acme.com";

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-user-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    const recallCall = fetchMock.mock.calls.find(([url]: [string]) => url.includes("recall"));
    expect(recallCall).toBeDefined();
    // Bank ID should include user segment
    expect(recallCall?.[0]).toContain(
      encodeURIComponent("paperclip::co-1::ag-1::user::alice@acme.com")
    );

    // Verify userId was cached in state for tool calls
    const cachedUserId = harness.getState({
      scopeKind: "run",
      scopeId: "run-user-1",
      stateKey: "user-id",
    });
    expect(cachedUserId).toBe("alice@acme.com");
  });

  it("routes recall to static bankId when dynamicBankId is not true", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      bankId: "spool-farm",
      dynamicBankId: false,
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Shared project context",
    });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-static-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    const recallCall = fetchMock.mock.calls.find(([url]: [string]) => url.includes("recall"));
    expect(recallCall).toBeDefined();
    expect(recallCall?.[0]).toContain(encodeURIComponent("spool-farm"));
    // Should NOT contain the dynamic derivation prefix
    expect(recallCall?.[0]).not.toContain(encodeURIComponent("paperclip::"));
  });

  it("skips recall when no issueId is provided", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-2" },
      { companyId: "co-1" }
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips recall when the issue has no title or description", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-2b", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not throw when Hindsight is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 }))
    );
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Fix bug" });

    await expect(
      harness.emit(
        "agent.run.started",
        { agentId: "ag-1", runId: "run-3", issueId: issue.id },
        { companyId: "co-1" }
      )
    ).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// issue.comment.created — auto-retain
// ---------------------------------------------------------------------------

describe("issue.comment.created", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = mockFetch([{ url: /memories$/, body: { success: true } }]);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retains the full comment body with the commentId as document ID", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Refactor auth",
      assigneeAgentId: "ag-1",
    });
    const comment = await harness.ctx.issues.createComment(
      issue.id,
      "Refactored auth. Migrated to JWT with 24h expiry.",
      "co-1",
      { authorAgentId: "ag-1" }
    );

    await harness.emit(
      "issue.comment.created",
      { commentId: comment.id, agentId: "ag-1", runId: "run-1" },
      { companyId: "co-1", entityId: issue.id }
    );

    const retainCall = fetchMock.mock.calls.find(([url]: [string]) => /memories$/.test(url));
    expect(retainCall).toBeDefined();
    const body = JSON.parse(retainCall?.[1]?.body as string) as {
      items: Array<{ content: string; document_id?: string }>;
    };
    expect(body.items[0]?.content).toContain("JWT");
    expect(body.items[0]?.document_id).toBe(comment.id);
  });

  it("skips retain when comment has no agent author and issue has no assignee", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "x" });
    const comment = await harness.ctx.issues.createComment(issue.id, "User message", "co-1");

    await harness.emit(
      "issue.comment.created",
      { commentId: comment.id, agentId: null },
      { companyId: "co-1", entityId: issue.id }
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips retain when autoRetain is false", async () => {
    const harness = buildHarness({ ...DEFAULT_CONFIG, autoRetain: false });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "x",
      assigneeAgentId: "ag-1",
    });
    const comment = await harness.ctx.issues.createComment(issue.id, "Some output", "co-1", {
      authorAgentId: "ag-1",
    });

    await harness.emit(
      "issue.comment.created",
      { commentId: comment.id, agentId: "ag-1" },
      { companyId: "co-1", entityId: issue.id }
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips retain when commentId is missing", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "x" });

    await harness.emit("issue.comment.created", {}, { companyId: "co-1", entityId: issue.id });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to the issue assignee for bank attribution when comment has no agent author", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "x",
      assigneeAgentId: "ag-assignee",
    });
    const comment = await harness.ctx.issues.createComment(
      issue.id,
      "User says: please do X",
      "co-1"
    );

    await harness.emit(
      "issue.comment.created",
      { commentId: comment.id, agentId: null },
      { companyId: "co-1", entityId: issue.id }
    );

    const retainCall = fetchMock.mock.calls.find(([url]: [string]) => /memories$/.test(url));
    expect(retainCall).toBeDefined();
    expect(retainCall?.[0]).toContain("paperclip%3A%3Aco-1%3A%3Aag-assignee");
  });
});

// ---------------------------------------------------------------------------
// hindsight_recall tool
// ---------------------------------------------------------------------------

describe("hindsight_recall tool", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns cached memories from run start without additional API call for the same query", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Update UI",
    });

    vi.stubGlobal(
      "fetch",
      mockFetch([{ url: /recall/, body: { results: [{ text: "User prefers dark mode" }] } }])
    );
    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    const callsBefore = (vi.mocked(fetch) as ReturnType<typeof vi.fn>).mock.calls.length;
    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "Update UI" },
      {},
      { agentId: "ag-1", runId: "run-1", companyId: "co-1", projectId: "proj-1" }
    );

    expect((result as { content: string }).content).toContain("dark mode");
    const callsAfter = (vi.mocked(fetch) as ReturnType<typeof vi.fn>).mock.calls.length;
    // No new recall call — returned from cache
    expect(callsAfter).toBe(callsBefore);
  });

  it("performs a live recall when the query differs from the run-start query", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Update UI",
    });

    vi.stubGlobal(
      "fetch",
      mockFetch([{ url: /recall/, body: { results: [{ text: "User prefers dark mode" }] } }])
    );
    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    const liveFetch = mockFetch([
      { url: /recall/, body: { results: [{ text: "Hosting decision is still open" }] } },
    ]);
    vi.stubGlobal("fetch", liveFetch);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "hosting decision" },
      {},
      { agentId: "ag-1", runId: "run-1", companyId: "co-1", projectId: "proj-1" }
    );

    expect((result as { content: string }).content).toContain("Hosting decision");
    expect((result as { content: string }).content).not.toContain("dark mode");
    const recallCall = liveFetch.mock.calls.find(([url]: [string]) => url.includes("recall"));
    const body = JSON.parse(recallCall?.[1]?.body as string) as { query: string };
    expect(body.query).toBe("hosting decision");
  });

  it("falls back to live recall when no cached state", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch([{ url: /recall/, body: { results: [{ text: "Agent is a Python specialist" }] } }])
    );
    const harness = buildHarness();
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "specialization" },
      {},
      { agentId: "ag-1", runId: "run-2", companyId: "co-1", projectId: "proj-1" }
    );

    expect((result as { content: string }).content).toContain("Python specialist");
  });

  it("aborts the request after requestTimeoutMs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError"))
            );
          })
      )
    );
    const harness = buildHarness({ ...DEFAULT_CONFIG, requestTimeoutMs: 50 });
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "anything" },
      {},
      { agentId: "ag-1", runId: "run-3", companyId: "co-1", projectId: "proj-1" }
    );

    expect((result as { content: string }).content).toContain("Memory recall failed");
  });
});

describe("HindsightClient timeout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function timeoutUsed(timeoutMs?: number): Promise<number | undefined> {
    vi.stubGlobal("fetch", mockFetch([{ url: /recall/, body: { results: [] } }]));
    const spy = vi.spyOn(globalThis, "setTimeout");
    await new HindsightClient("http://localhost:8888", undefined, timeoutMs).recall("b", "q");
    return spy.mock.calls[0]?.[1];
  }

  it("defaults to 15s", async () => {
    expect(await timeoutUsed()).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it("uses a custom timeout", async () => {
    expect(await timeoutUsed(45_000)).toBe(45_000);
  });

  it("ignores invalid timeouts", async () => {
    expect(await timeoutUsed(0)).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(await timeoutUsed(Number.NaN)).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
  });
});

// ---------------------------------------------------------------------------
// hindsight_retain tool
// ---------------------------------------------------------------------------

describe("hindsight_retain tool", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stores content via Hindsight retain endpoint", async () => {
    const fetchMock = mockFetch([{ url: /memories$/, body: { success: true } }]);
    vi.stubGlobal("fetch", fetchMock);
    const harness = buildHarness();
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_retain",
      { content: "Decision: use Postgres not MySQL" },
      {},
      { agentId: "ag-1", runId: "run-1", companyId: "co-1", projectId: "proj-1" }
    );

    expect((result as { content: string }).content).toBe("Memory saved.");
    const call = fetchMock.mock.calls.find(([url]: [string]) => /memories$/.test(url));
    const body = JSON.parse(call?.[1]?.body as string) as {
      items: Array<{ content: string }>;
    };
    expect(body.items[0]?.content).toContain("Postgres");
  });
});

// ---------------------------------------------------------------------------
// onValidateConfig
// ---------------------------------------------------------------------------

describe("onValidateConfig", () => {
  it("fails when hindsightApiUrl is missing", async () => {
    const result = await plugin.definition.onValidateConfig!({ hindsightApiUrl: "" });
    expect(result.ok).toBe(false);
    expect(result.errors?.some((e) => e.includes("hindsightApiUrl"))).toBe(true);
  });

  it("fails when Hindsight is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 }))
    );
    const result = await plugin.definition.onValidateConfig!({
      hindsightApiUrl: "http://localhost:8888",
    });
    expect(result.ok).toBe(false);
    vi.unstubAllGlobals();
  });

  it("passes with a reachable Hindsight instance", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 }))
    );
    const result = await plugin.definition.onValidateConfig!({
      hindsightApiUrl: "http://localhost:8888",
    });
    expect(result.ok).toBe(true);
    vi.unstubAllGlobals();
  });
});

// ---------------------------------------------------------------------------
// enabledAgentIds gate
// ---------------------------------------------------------------------------

describe("enabledAgentIds", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = mockFetch([
      { url: /memories\/recall/, body: { results: [] } },
      { url: /memories$/, body: { success: true } },
    ]);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("skips recall when agent is not in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Test" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-2", runId: "run-enabled-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("performs recall when agent is in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Test" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-enabled-2", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(fetchMock).toHaveBeenCalled();
    const recallCall = fetchMock.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes("/memories/recall")
    );
    expect(recallCall).toBeDefined();
  });

  it("treats empty enabledAgentIds array as all agents allowed", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: [],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Test" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-any", runId: "run-enabled-3", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(fetchMock).toHaveBeenCalled();
  });

  it("treats unset enabledAgentIds as all agents allowed (unchanged behavior)", async () => {
    const harness = buildHarness(DEFAULT_CONFIG);
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Test" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-any", runId: "run-enabled-4", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(fetchMock).toHaveBeenCalled();
  });

  it("skips retain when agent is not in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Test",
      assigneeAgentId: "ag-2",
    });

    const comment = await harness.ctx.issues.createComment(issue.id, "comment body", "co-1", {
      authorAgentId: "ag-2",
    });
    await harness.emit(
      "issue.comment.created",
      { agentId: "ag-2", commentId: comment.id },
      { companyId: "co-1", entityId: issue.id }
    );

    const retainCalls = fetchMock.mock.calls.filter(([url]: [string]) => /memories$/.test(url));
    expect(retainCalls.length).toBe(0);
  });

  it("recall tool refuses when agent is not in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "anything" },
      {},
      {
        agentId: "ag-2",
        runId: "run-tool-1",
        companyId: "co-1",
      }
    );

    expect(String(result.content)).toContain("not enabled for this agent");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retain tool refuses when agent is not in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_retain",
      { content: "a secret" },
      {},
      {
        agentId: "ag-2",
        runId: "run-tool-2",
        companyId: "co-1",
      }
    );

    expect(String(result.content)).toContain("not enabled for this agent");
    const retainCalls = fetchMock.mock.calls.filter(([url]: [string]) => /memories$/.test(url));
    expect(retainCalls.length).toBe(0);
  });

  it("recall tool works when agent is in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);

    await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "anything" },
      {},
      {
        agentId: "ag-1",
        runId: "run-tool-3",
        companyId: "co-1",
      }
    );

    const recallCall = fetchMock.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes("/memories/recall")
    );
    expect(recallCall).toBeDefined();
  });

  it("retain tool works when agent is in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);

    await harness.executeConnectorTool(
      "memory",
      "hindsight_retain",
      { content: "a decision" },
      {},
      {
        agentId: "ag-1",
        runId: "run-tool-4",
        companyId: "co-1",
      }
    );

    const retainCalls = fetchMock.mock.calls.filter(([url]: [string]) => /memories$/.test(url));
    expect(retainCalls.length).toBe(1);
  });

  it("tools stay available to every agent when enabledAgentIds is unset", async () => {
    const harness = buildHarness(DEFAULT_CONFIG);
    await setupPlugin(harness);

    const result = await harness.executeConnectorTool(
      "memory",
      "hindsight_recall",
      { query: "anything" },
      {},
      {
        agentId: "ag-whoever",
        runId: "run-tool-5",
        companyId: "co-1",
      }
    );

    expect(String(result.content)).not.toContain("not enabled for this agent");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("performs retain when agent is in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Test" });

    const comment = await harness.ctx.issues.createComment(issue.id, "comment body", "co-1", {
      authorAgentId: "ag-1",
    });
    await harness.emit(
      "issue.comment.created",
      { agentId: "ag-1", commentId: comment.id },
      { companyId: "co-1", entityId: issue.id }
    );

    const retainCalls = fetchMock.mock.calls.filter(([url]: [string]) => /memories$/.test(url));
    expect(retainCalls.length).toBeGreaterThan(0);
  });

  it("skips retain for issue assignee when assignee not in enabledAgentIds allowlist", async () => {
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["ag-1"],
    });
    await setupPlugin(harness);
    const issue = await seedIssue(harness, {
      companyId: "co-1",
      title: "Test",
      assigneeAgentId: "ag-2",
    });

    const comment = await harness.ctx.issues.createComment(issue.id, "user comment", "co-1");
    await harness.emit(
      "issue.comment.created",
      { commentId: comment.id },
      { companyId: "co-1", entityId: issue.id }
    );

    const retainCalls = fetchMock.mock.calls.filter(([url]: [string]) => /memories$/.test(url));
    expect(retainCalls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Hindsight Cloud API key — secret reference
// ---------------------------------------------------------------------------

describe("manifest version", () => {
  it("matches package.json, so the host shows the version that is installed", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(manifest.version).toBe(pkg.version);
  });
});

describe("hindsightApiKeyRef", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is declared as a secret-ref field that admits the picker's reference object", () => {
    const field = (
      manifest.instanceConfigSchema as {
        properties: Record<string, { format?: string; oneOf?: Array<Record<string, unknown>> }>;
      }
    ).properties.hindsightApiKeyRef;

    // Without `format` the host renders a plain text box, stores whatever is
    // typed, and every resolve() fails closed on a bare string.
    expect(field?.format).toBe("secret-ref");

    // With `format` alone but `type: "string"`, the host's Ajv pass rejects what
    // its own picker submits: "Configuration does not match the plugin's
    // instanceConfigSchema". The schema must admit the reference object too.
    const objectBranch = field?.oneOf?.find((branch) => branch.type === "object") as
      | { required?: string[]; properties?: Record<string, unknown> }
      | undefined;
    expect(objectBranch).toBeDefined();
    expect(objectBranch?.required).toEqual(["type", "secretId"]);
    expect(field?.oneOf?.some((branch) => branch.type === "string")).toBe(true);
  });

  it("resolves the stored reference for the run's company and authenticates recall", async () => {
    const fetchMock = mockFetch([{ url: /recall/, body: { results: [] } }]);
    vi.stubGlobal("fetch", fetchMock);

    const secretRef = { type: "secret_ref" as const, secretId: "sec-1" };
    const harness = buildHarness({ ...DEFAULT_CONFIG, hindsightApiKeyRef: secretRef });
    const resolve = vi.spyOn(harness.ctx.secrets, "resolve").mockResolvedValue("hs-cloud-key");
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Ship it" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(resolve).toHaveBeenCalledWith(secretRef, {
      companyId: "co-1",
      configPath: "hindsightApiKeyRef",
    });

    const recallCall = fetchMock.mock.calls.find(([url]: [string]) => url.includes("recall"));
    const headers = recallCall?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer hs-cloud-key");
  });

  it("never touches the secrets client when no reference is configured", async () => {
    const fetchMock = mockFetch([{ url: /recall/, body: { results: [] } }]);
    vi.stubGlobal("fetch", fetchMock);

    const harness = buildHarness();
    const resolve = vi.spyOn(harness.ctx.secrets, "resolve");
    await setupPlugin(harness);
    const issue = await seedIssue(harness, { companyId: "co-1", title: "Self-hosted" });

    await harness.emit(
      "agent.run.started",
      { agentId: "ag-1", runId: "run-1", issueId: issue.id },
      { companyId: "co-1" }
    );

    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("Hindsight pages", () => {
  const run = { agentId: "ag-1", runId: "run-1", companyId: "co-1", projectId: "proj-1" };
  const search = "hindsight_search_pages";
  const read = "hindsight_read_page";
  afterEach(() => { vi.unstubAllGlobals(); });

  it("searches and reads full Markdown with GET in the same derived bank", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    const page = { id: "kp-123", name: "Engineering", snippet: "Example", source_query: "private" };
    const body = "## Lessons\n\n" + "Long reference. ".repeat(800);
    const fetchMock = mockFetch([
      { url: "/pages/search", body: { results: [page] } },
      { url: "/pages/kp-123", body: { name: page.name, body } },
    ]);
    vi.stubGlobal("fetch", fetchMock);
    const found = await harness.executeConnectorTool("memory", search, { query: "A & B" }, {}, run);
    const hits = JSON.parse((found as { content: string }).content);
    expect(hits).toEqual([{ pageId: page.id, name: page.name, snippet: page.snippet }]);
    const result = await harness.executeConnectorTool("memory", read, { pageId: hits[0].pageId }, {}, run);
    expect(result).toEqual({ content: body });
    const path = "http://localhost:8888/v1/default/banks/paperclip%3A%3Aco-1%3A%3Aag-1/pages/";
    expect(fetchMock).toHaveBeenNthCalledWith(1, path + "search?q=A+%26+B", expect.objectContaining({ method: "GET" }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, path + page.id, expect.objectContaining({ method: "GET" }));
  });

  it("rejects empty searches and malformed page IDs before network access", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    vi.stubGlobal("fetch", vi.fn());
    await harness.executeConnectorTool("memory", search, { query: " " }, {}, run);
    await harness.executeConnectorTool("memory", read, { pageId: "kp-../other" }, {}, run);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks the agent allowlist on both tools", async () => {
    const harness = buildHarness({ ...DEFAULT_CONFIG, enabledAgentIds: ["ag-2"] });
    await setupPlugin(harness);
    vi.stubGlobal("fetch", vi.fn());
    for (const tool of [search, read]) {
      const args = tool === search ? { query: "test" } : { pageId: "kp-test" };
      const result = await harness.executeConnectorTool("memory", tool, args, {}, run);
      expect(result).toMatchObject({ content: expect.stringContaining("not enabled") });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes empty matches, pending pages and failures without exposing server errors", async () => {
    const harness = buildHarness();
    await setupPlugin(harness);
    vi.stubGlobal("fetch", mockFetch([
      { url: "/pages/search", body: { results: [] } },
      { url: "/pages/kp-empty", body: { body: null } },
      { url: "/pages/kp-error", body: "sensitive data", status: 500 },
    ]));
    const invoke = (tool: string, args: Record<string, string>) =>
      harness.executeConnectorTool("memory", tool, args, {}, run);
    expect(await invoke(search, { query: "test" })).toEqual({ content: "No matching Hindsight pages." });
    expect(await invoke(read, { pageId: "kp-empty" })).toMatchObject({ content: expect.stringContaining("no content yet") });
    expect(await invoke(read, { pageId: "kp-error" })).toEqual({ content: "Unable to read this Hindsight page." });
  });
});

describe("hindsight_reflect tool", () => {
  const run = { agentId: "ag-1", runId: "run-1", companyId: "co-1", projectId: "proj-1" };
  const query = "Why did we stagger backups?";
  const secret = { type: "secret_ref", secretId: "sec-1" };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("exposes reflection only through its own 60-second connector", async () => {
    const parsed = pluginManifestV1Schema.parse(manifest);
    expect(parsed.tools ?? []).toEqual([]);
    const method = (slug: string) => parsed.apps?.find((app) => app.slug === slug)?.methods[0];
    expect(method("memory")).toMatchObject({
      transport: "plugin",
      timeoutMs: 10_000,
      tools: { kind: "static", list: [
        { name: "hindsight_recall", risk: "read" },
        { name: "hindsight_search_pages", risk: "read" },
        { name: "hindsight_read_page", risk: "read" },
        { name: "hindsight_retain", risk: "write" },
      ] },
    });
    expect(method("reflection")).toMatchObject({
      transport: "plugin",
      timeoutMs: 60_000,
      tools: { kind: "static", list: [{
        name: "hindsight_reflect",
        risk: "read",
        parametersSchema: {
          oneOf: [{ required: ["query"] }, { required: ["reflectionId"] }],
          additionalProperties: false,
          properties: { query: { type: "string", pattern: "\\S" } },
        },
      }] },
    });
    const harness = buildHarness();
    await setupPlugin(harness);
    await expect(harness.executeConnectorTool("memory", "hindsight_reflect", { query }))
      .rejects.toThrow("No connector tool handler");
  });

  async function delayedReflection(delay: number) {
    const harness = buildHarness({ ...DEFAULT_CONFIG, requestTimeoutMs: 15_000 });
    await setupPlugin(harness);
    vi.useFakeTimers();
    const fetch = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ text: "full answer" })), delay);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        });
      })
    );
    vi.stubGlobal("fetch", fetch);
    const call = (params: object, actor = run, connection = {}) =>
      harness.executeConnectorTool("reflection", "hindsight_reflect", params, connection, actor);
    return { call, fetch };
  }

  function pendingId(result: { content: string }) {
    expect(result.content).toContain("Reflection pending");
    const id = result.content.match(/"reflectionId":"([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    return id!;
  }

  it("keeps the full request alive across polls and duplicate submissions", async () => {
    const { call, fetch } = await delayedReflection(123_000);
    const first = call({ query });
    const duplicate = call({ query });
    await vi.advanceTimersByTimeAsync(50_000);
    const reflectionId = pendingId(await first);
    expect(pendingId(await duplicate)).toBe(reflectionId);
    const poll = call({ reflectionId });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(pendingId(await poll)).toBe(reflectionId);
    const last = call({ reflectionId });
    await vi.advanceTimersByTimeAsync(23_000);
    expect(await last).toEqual({ content: "full answer" });
    expect((await call({ reflectionId })).content).toContain("unavailable");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ query });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isolates answers by caller and delivers a result completed between polls", async () => {
    const { call, fetch } = await delayedReflection(58_000);
    const first = call({ query });
    await vi.advanceTimersByTimeAsync(60_000);
    const params = { reflectionId: pendingId(await first) };
    for (const actor of [{ agentId: "other" }, { companyId: "other" }, { runId: "other" }]) {
      expect((await call(params, { ...run, ...actor })).content).toContain("unavailable");
    }
    expect((await call(params, run, { grantId: "other" })).content).toContain("unavailable");
    expect((await call({ ...params, query })).content).toContain("either");
    expect(await call(params)).toEqual({ content: "full answer" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("expires unread results without submitting the question again", async () => {
    const { call, fetch } = await delayedReflection(58_000);
    const first = call({ query });
    await vi.advanceTimersByTimeAsync(180_000);
    expect((await call({ reflectionId: pendingId(await first) })).content).toContain("unavailable");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("enforces a single five-minute deadline across all polls", async () => {
    const { call, fetch } = await delayedReflection(400_000);
    const first = call({ query });
    await vi.advanceTimersByTimeAsync(260_000);
    const poll = call({ reflectionId: pendingId(await first) });
    await vi.advanceTimersByTimeAsync(40_000);
    expect((await poll).content).toContain("timed out after five minutes");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls native Reflect with the run's bank and secret", async () => {
    const text = "Simultaneous backups slowed writes, so we split them into two windows.";
    const request = mockFetch([{ url: /\/reflect$/, body: { text } }]);
    vi.stubGlobal("fetch", request);
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: [run.agentId],
      bankGranularity: ["company", "agent", "user"],
      hindsightApiKeyRef: secret,
    });
    const resolve = vi.spyOn(harness.ctx.secrets, "resolve").mockResolvedValue("test-key");
    await setupPlugin(harness);
    const scope = { scopeKind: "run" as const, scopeId: run.runId };
    await harness.ctx.state.set({ ...scope, stateKey: "user-id" }, "a@example.org");
    await harness.ctx.state.set({ ...scope, stateKey: "recalled-query" }, query);
    await harness.ctx.state.set({ ...scope, stateKey: "recalled-memories" }, "cached fact");
    expect(request).not.toHaveBeenCalled();
    const result = await harness.executeConnectorTool("reflection", "hindsight_reflect", { query }, {}, run);
    expect(result).toMatchObject({ content: text });
    expect(resolve).toHaveBeenCalledWith(secret, {
      companyId: run.companyId,
      configPath: "hindsightApiKeyRef",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "http://localhost:8888/v1/default/banks/paperclip%3A%3Aco-1%3A%3Aag-1%3A%3Auser%3A%3Aa%40example.org/reflect",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ query }),
        headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
      })
    );
  });

  it.each([{}, { query: "" }, { query: "  \n" }, { query: 42 }])(
    "rejects invalid input %j before fetching",
    async (params) => {
      vi.stubGlobal("fetch", vi.fn());
      const harness = buildHarness();
      await setupPlugin(harness);
      expect(await harness.executeConnectorTool("reflection", "hindsight_reflect", params, {}, run)).toMatchObject({
        content: expect.stringContaining("nonblank query"),
      });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("blocks excluded agents before resolving credentials", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const harness = buildHarness({
      ...DEFAULT_CONFIG,
      enabledAgentIds: ["other"],
      hindsightApiKeyRef: secret,
    });
    const resolve = vi.spyOn(harness.ctx.secrets, "resolve");
    await setupPlugin(harness);
    expect(await harness.executeConnectorTool("reflection", "hindsight_reflect", { query }, {}, run)).toMatchObject({
      content: expect.stringContaining("not enabled"),
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the configured static bank and reports empty answers", async () => {
    vi.stubGlobal("fetch", mockFetch([{ url: "/banks/team%2Fone/reflect", body: { text: "  " } }]));
    const harness = buildHarness({ ...DEFAULT_CONFIG, dynamicBankId: false, bankId: "team/one" });
    await setupPlugin(harness);
    expect(await harness.executeConnectorTool("reflection", "hindsight_reflect", { query }, {}, run)).toMatchObject({
      content: "Hindsight returned no reflection.",
    });
  });

  it("keeps server error details out of tool output", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch([{ url: /reflect$/, status: 503, body: { error: "Bearer test-key" } }])
    );
    const harness = buildHarness();
    await setupPlugin(harness);
    const result = await harness.executeConnectorTool("reflection", "hindsight_reflect", { query }, {}, run);
    expect(result).toMatchObject({ content: expect.stringContaining("reflection failed") });
    expect(JSON.stringify(result)).not.toContain("test-key");
  });
});

describe("raw tool history", () => {
  const run = { agentId: "ag-1", runId: "run-1", issueId: "iss-1" };
  const company = { companyId: "co-1" };
  const config = { ...DEFAULT_CONFIG, captureToolHistory: true };
  function event(seq: number, eventType: string, payload: unknown) {
    return { ...run, ...company, seq, eventType, payload: { prpEvent: { itemId: "call", payload } } };
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(["finished", "failed", "cancelled"] as const)("retains ordered calls across pages on %s", async (terminal) => {
    const harness = buildHarness(config);
    await setupPlugin(harness);
    const first = [
      event(1, "item.started", { item: { type: "tool_use", input: { arg: "--wrong" } } }),
      event(2, "tool.execution.completed", { status: "failed", exitCode: 1, output: "invalid flag" }),
      event(3, "item.completed", { item: { type: "agentMessage", text: "exclude" } }),
      event(4, "item.completed", { item: { type: "reasoning", text: "exclude" } }),
    ];
    const second = [
      event(5, "tool.execution.started", { name: "build --fixed" }),
      event(6, "tool.execution.completed", { exitCode: 0, output: "built" }),
      event(7, "item.completed", { item: { type: "tool_result", result: "success" } }),
      event(8, "item.completed", { item: { type: "webSearch", query: "build docs" } }),
    ];
    const mock = mockFetch([
      { url: "afterSeq=0", body: first }, { url: "afterSeq=4", body: second },
      { url: "afterSeq=8", body: [] }, { url: /memories$/, body: {} },
    ]);
    vi.stubGlobal("fetch", mock);
    await harness.emit(`agent.run.${terminal}`, run, company);
    expect(mock).toHaveBeenCalledTimes(4);
    const [url, init] = vi.mocked(fetch).mock.calls[3];
    expect(url).toContain("paperclip%3A%3Aco-1%3A%3Aag-1/memories");
    const [item] = JSON.parse(String(init?.body)).items;
    expect(item.document_id).toBe("paperclip-tools-run-1");
    expect(item.metadata).toMatchObject({ ...run, ...company });
    expect(item.content).not.toContain("exclude");
    expect(item.content).toMatch(/--wrong.*invalid flag.*build --fixed.*built.*success.*build docs/s);
  });

  it("captures newly added agents without per-agent configuration", async () => {
    const harness = buildHarness(config);
    await setupPlugin(harness);
    const agentId = "new-agent";
    const mock = mockFetch([
      { url: "afterSeq=0", body: [{ ...event(1, "tool.execution.completed", { exitCode: 0 }), agentId }] },
      { url: "afterSeq=1", body: [] },
      { url: /memories$/, body: {} },
    ]);
    vi.stubGlobal("fetch", mock);
    await harness.emit("agent.run.finished", { ...run, agentId }, company);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(mock.mock.calls[2][0]).toContain("new-agent/memories");
  });

  it.each([{}, { captureToolHistory: false }, { toolHistoryAgentIds: [run.agentId] }, { ...config, enabledAgentIds: ["other"] }])(
    "makes no requests without both permissions", async (options) => {
      const harness = buildHarness({ ...DEFAULT_CONFIG, ...options });
      await setupPlugin(harness);
      vi.stubGlobal("fetch", vi.fn());
      await harness.emit("agent.run.finished", run, company);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([{ agentId: "other" }, { companyId: "other" }, { runId: "other" }, { seq: 1 }])(
    "never submits partial or mismatched histories", async (change) => {
      const harness = buildHarness(config);
      await setupPlugin(harness);
      const row = event(1, "tool.execution.completed", { output: "test" });
      const mock = mockFetch([
        { url: "afterSeq=0", body: [row, { ...row, seq: 2, ...change }] },
        { url: "afterSeq=", body: [] },
      ]);
      vi.stubGlobal("fetch", mock);
      await harness.emit("agent.run.failed", run, company);
      expect(mock).toHaveBeenCalledTimes(1);
      expect(String(mock.mock.calls[0][0])).toContain("/heartbeat-runs/run-1/events");
    }
  );
});

describe("repository scopes", () => {
  const run = { companyId: "co-1", projectId: "proj", runId: "run-1", agentId: "ag-1" };
  const workspace = { id: "ws", repoUrl: "git@github.com:Team/LAD2.git" };
  afterEach(() => { vi.unstubAllGlobals(); });

  it("scopes a run, comments, saved notes and raw tools to one canonical repository", async () => {
    const h = buildHarness({ ...DEFAULT_CONFIG, captureToolHistory: true });
    await setupPlugin(h);
    const issue = await seedIssue(h, { companyId: run.companyId, title: "Launch" });
    vi.spyOn(h.ctx.issues, "get").mockResolvedValue({ ...issue, projectId: run.projectId, projectWorkspaceId: "ws" });
    vi.spyOn(h.ctx.projects, "listWorkspaces").mockResolvedValue([workspace] as any);
    const msg = await h.ctx.issues.createComment(issue.id, "Evidence", run.companyId, { authorAgentId: run.agentId });
    const mock = mockFetch([
      { url: "/recall", body: { results: [{ text: "cached result" }] } },
      { url: /memories$/, body: {} },
      { url: "afterSeq=0", body: [{ ...run, seq: 1, eventType: "tool.execution.completed", payload: { prpEvent: { payload: { exitCode: 1 } } } }] },
      { url: "afterSeq=1", body: [] },
    ]);
    vi.stubGlobal("fetch", mock);
    const event = { ...run, issueId: issue.id };
    await h.emit("agent.run.started", event, run);
    await h.emit("issue.comment.created", { commentId: msg.id, agentId: run.agentId }, { ...run, entityId: issue.id });
    await h.executeConnectorTool("memory", "hindsight_retain", { content: "Save" }, {}, run);
    await h.emit("agent.run.finished", event, run);
    await h.executeConnectorTool("memory", "hindsight_recall", { query: "Launch", repository: "shared" }, {}, run);
    const bodies = vi.mocked(fetch).mock.calls.flatMap(([, init]) => init?.body ? [JSON.parse(String(init.body))] : []);
    expect(bodies[0]).toMatchObject({ tags: ["repo:team/lad2"], tags_match: "all_strict" });
    expect(bodies.at(-1)).toMatchObject({ tags: [], tags_match: "exact" });
    const items = bodies.flatMap(b => b.items ?? []);
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item.tags).toContain("repo:team/lad2");
      expect(item.observation_scopes).toEqual([["repo:team/lad2"]]);
    }
  });

  it("separates repository filters on reflection, page search and page reads", async () => {
    const h = buildHarness();
    await setupPlugin(h);
    const mock = mockFetch([
      { url: "/reflect", body: { text: "answer" } },
      { url: "/pages/search", body: { results: [] } },
      { url: "/pages/kp-other", body: { tags: ["repo:team/other"], body: "wrong project" } },
    ]);
    vi.stubGlobal("fetch", mock);
    const params = { repository: "Team/LAD2", query: "Lessons" };
    await h.executeConnectorTool("reflection", "hindsight_reflect", params, {}, run);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({
      query: "Lessons", tags: ["repo:team/lad2"], tags_match: "all_strict",
    });
    await h.executeConnectorTool("memory", "hindsight_search_pages", params, {}, run);
    expect(mock.mock.calls[1][0]).toContain("tags_match=all_strict&tags=repo%3Ateam%2Flad2");
    const result = await h.executeConnectorTool("memory", "hindsight_read_page", {
      repository: params.repository, pageId: "kp-other",
    }, {}, run);
    expect(result).toMatchObject({ content: expect.stringContaining("outside") });
  });

  it("keeps conflicting CLI and API targets out of repository history", async () => {
    const { hasOtherTarget } = await import("../src/repository.js");
    const shell = (name: string) => JSON.stringify({ eventType: "tool.execution.started", data: { name } });
    const api = JSON.stringify({ eventType: "item.started", data: {
      type: "tool_use", input: { owner: "team", repo: "other" },
    } });
    expect(hasOtherTarget([shell("git clone https://github.com/Team/LAD2.git")], "team/lad2")).toBe(false);
    expect(hasOtherTarget([shell("gh pr view -R team/other")], "team/lad2")).toBe(true);
    expect(hasOtherTarget([api], "team/lad2")).toBe(true);
  });

  it("does not infer a repository from a mixed or unrecognized workspace", async () => {
    const h = buildHarness();
    const { githubRepo, projectRepo } = await import("../src/repository.js");
    expect(githubRepo("https://github.com/Team/LAD2.git/")).toBe("team/lad2");
    expect(githubRepo("https://other.example/Team/LAD2.git")).toBeUndefined();
    vi.spyOn(h.ctx.projects, "listWorkspaces").mockResolvedValue([workspace, { repoUrl: "https://github.com/team/other" }] as any);
    expect(await projectRepo(h.ctx, run.companyId, run.projectId)).toBeUndefined();
  });
});
