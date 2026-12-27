/**
 * Minimal Hindsight HTTP client for use inside the plugin worker.
 *
 * Uses native fetch (Node 20+). No external dependencies.
 */

import { attribution, filter } from "./repository.js";
import { createRequire } from "node:module";

function loadPackageVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)("../package.json") as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const USER_AGENT = `hindsight-paperclip/${loadPackageVersion()}`;

export interface Memory {
  text: string;
  type?: string;
}

export interface RecallResponse {
  results: Memory[];
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export class HindsightClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, token?: string, timeoutMs?: number) {
    const url = baseUrl.trim();
    if (!url) throw new Error("hindsightApiUrl is required");
    this.baseUrl = url.replace(/\/$/, "");
    this.token = token;
    this.timeoutMs =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };
    if (this.token) h["Authorization"] = `Bearer ${this.token}`;
    return h;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status} from ${path}: ${text}`);
      }

      return (await resp.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async recall(bankId: string, query: string, budget = "mid", repo?: string): Promise<RecallResponse> {
    const path = `/v1/default/banks/${encodeURIComponent(bankId)}/memories/recall`;
    return this.request<RecallResponse>("POST", path, {
      query,
      budget,
      max_tokens: 1024,
      ...filter(repo),
    });
  }

  async searchPages(bankId: string, query: string, repo?: string) {
    const path = `/v1/default/banks/${encodeURIComponent(bankId)}/pages/search`;
    const params = new URLSearchParams({ q: query });
    const scope = filter(repo);
    if (scope.tags_match) params.set("tags_match", scope.tags_match);
    for (const tag of scope.tags ?? []) params.append("tags", tag);
    return this.request<{ results: Array<{ id: string; name: string; snippet?: string }> }>(
      "GET", `${path}?${params}`
    );
  }

  async readPage(bankId: string, pageId: string) {
    const path = `/v1/default/banks/${encodeURIComponent(bankId)}/pages/${encodeURIComponent(pageId)}`;
    return this.request<{ name: string; body: string | null; tags?: string[] }>("GET", path);
  }

  async reflect(bankId: string, query: string, repo?: string): Promise<{ text: string }> {
    const path = `/v1/default/banks/${encodeURIComponent(bankId)}/reflect`;
    return this.request("POST", path, { query, ...filter(repo) });
  }

  async retain(
    bankId: string,
    content: string,
    documentId?: string,
    metadata?: Record<string, string>,
    repo?: string,
    source = "note"
  ): Promise<void> {
    const path = `/v1/default/banks/${encodeURIComponent(bankId)}/memories`;
    const item: Record<string, unknown> = {
      content,
      context: "paperclip",
    };
    if (documentId) item["document_id"] = documentId;
    if (repo && metadata) Object.assign(item, attribution(repo, source, metadata));
    if (metadata) item["metadata"] = metadata;
    await this.request("POST", path, { items: [item], async: true });
  }

  async health(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.baseUrl}/health`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(5_000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }
}

export function formatMemories(memories: Memory[]): string {
  if (memories.length === 0) return "";
  return memories.map((m) => `- ${m.text}`).join("\n");
}
