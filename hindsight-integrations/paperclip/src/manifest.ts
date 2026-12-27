import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const MEMORY_APP = "memory";
export const REFLECT_APP = "reflection";
export const REFLECT_TIMEOUT_MS = 60_000;

const repository = {
  type: "string",
  description: "Strict GitHub owner/repo filter. Use shared for untagged notes. Defaults to the run repository, or the entire bank for unassigned runs.",
};

const manifest: PaperclipPluginManifestV1 = {
  id: "paperclip-plugin-hindsight",
  apiVersion: 1,
  version: "0.9.0",
  displayName: "Hindsight Memory",
  author: "Vectorize <support@vectorize.io>",
  description:
    "Persistent long-term memory for Paperclip agents. Automatically recalls relevant context before each run and retains agent output after — so every agent gets smarter over time.",
  categories: ["automation"],
  capabilities: [
    "events.subscribe",
    "connectors.provide",
    "plugin.state.read",
    "plugin.state.write",
    "http.outbound",
    "secrets.read-ref",
    "agents.read",
    "issues.read",
    "project.workspaces.read",
    "issue.comments.read",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  instanceConfigSchema: {
    type: "object",
    required: ["hindsightApiUrl"],
    properties: {
      hindsightApiUrl: {
        type: "string",
        title: "Hindsight API URL",
        description:
          "Base URL of your Hindsight instance. Defaults to Hindsight Cloud. Use http://localhost:8888 for self-hosted.",
        default: "https://api.hindsight.ai",
      },
      hindsightApiKeyRef: {
        // `format` drives the host's secret picker; the picker writes a
        // { type: "secret_ref", secretId } object, and the host validates the raw
        // config with Ajv before extracting refs — so the schema has to admit that
        // object as well as a plain string (a pasted value or a legacy UUID).
        format: "secret-ref",
        title: "Hindsight API Key (secret ref)",
        description:
          "Paperclip secret holding your Hindsight Cloud API key. Leave empty for self-hosted.",
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["type", "secretId"],
            properties: {
              type: { const: "secret_ref" },
              secretId: { type: "string" },
              version: { type: "string" },
            },
          },
        ],
      },
      dynamicBankId: {
        type: "boolean",
        title: "Dynamic Bank ID",
        description:
          "When true (default), bank ID is derived from bankGranularity. Set false and provide bankId to use a static shared bank.",
        default: true,
      },
      bankId: {
        type: "string",
        title: "Static Bank ID",
        description:
          "Static bank ID used when dynamicBankId is false. All agents sharing this value read/write the same memory bank.",
      },
      bankGranularity: {
        type: "array",
        title: "Bank Granularity",
        description:
          "Controls memory isolation when dynamicBankId is true. Default ['company', 'agent'] gives each agent its own bank per company. Add 'user' for per-user memory isolation (useful for GDPR compliance).",
        items: { type: "string", enum: ["company", "agent", "user"] },
        default: ["company", "agent"],
      },
      recallBudget: {
        type: "string",
        title: "Recall Budget",
        description: "'low' is fastest, 'mid' balances speed and depth, 'high' is most thorough.",
        enum: ["low", "mid", "high"],
        default: "mid",
      },
      requestTimeoutMs: {
        type: "number",
        title: "Request Timeout (ms)",
        description:
          "Timeout for recall and retain requests. Reflection has a separate five-minute deadline. Raise it for self-hosted instances where recall on long issue descriptions takes longer than the default.",
        minimum: 1000,
        default: 15000,
      },
      autoRetain: {
        type: "boolean",
        title: "Auto-retain Issue Comments",
        description:
          "Automatically retain the full body of every issue comment to Hindsight. Agents can still store memories explicitly with the hindsight_retain tool when this is off.",
        default: true,
      },
      captureToolHistory: {
        type: "boolean",
        title: "Capture tool history",
        description: "Store raw tool calls and results for all agents enabled for Hindsight, including future agents. May include secrets.",
        default: false,
      },
      paperclipPort: {
        type: "integer",
        title: "Local Paperclip API port for tool history",
        minimum: 1,
        maximum: 65535,
        default: 3100,
      },
      enabledAgentIds: {
        type: "array",
        title: "Enabled Agent IDs",
        description:
          "Restrict Hindsight memory access to these agent IDs only. Leave empty to enable for all agents (default).",
        items: { type: "string" },
      },
    },
  },
  apps: [
    {
      schemaVersion: 1,
      slug: MEMORY_APP,
      name: "Hindsight Memory",
      description: "Search and save memories, search pages and read their contents.",
      categories: ["ai"],
      branding: { logoUrl: "/brands/apps/api-key-generic.svg" },
      urlPatterns: [],
      methods: [{
        key: "default",
        transport: "plugin",
        auth: "none",
        ownershipModes: ["customer"],
        whenToUse: "Search and save memories, search pages and read their contents.",
        guidanceMd: "Uses the bank and credentials configured in the Hindsight Memory plugin.",
        riskTier: "S2",
        timeoutMs: 10_000,
        tools: {
          kind: "static",
          list: [
            {
              name: "hindsight_recall",
              risk: "read",
              displayName: "Recall from Memory",
              description:
                "Search Hindsight long-term memory for context relevant to a query. Use this before starting a task to surface relevant past decisions, preferences, and knowledge.",
              parametersSchema: {
                type: "object",
                required: ["query"],
                properties: {
                  repository,
                  query: {
                    type: "string",
                    description: "What to search for in memory",
                  },
                },
              },
            },
            {
              name: "hindsight_search_pages",
              risk: "read",
              displayName: "Search Hindsight Pages",
              description: "Find shared reference pages by topic. Returns titles, snippets and page IDs for hindsight_read_page.",
              parametersSchema: {
                type: "object",
                additionalProperties: false,
                required: ["query"],
                properties: { repository, query: { type: "string", pattern: "\\S" } },
              },
            },
            {
              name: "hindsight_read_page",
              risk: "read",
              displayName: "Read Hindsight Page",
              description: "Read the full Markdown body of a reference page using its pageId from hindsight_search_pages.",
              parametersSchema: {
                type: "object",
                additionalProperties: false,
                required: ["pageId"],
                properties: { repository, pageId: { type: "string", pattern: "^kp-[a-zA-Z0-9_-]+$" } },
              },
            },
            {
              name: "hindsight_retain",
              risk: "write",
              displayName: "Save to Memory",
              description:
                "Store important facts, decisions, or outcomes in Hindsight long-term memory for future runs.",
              parametersSchema: {
                type: "object",
                required: ["content"],
                properties: {
                  content: {
                    type: "string",
                    description: "The content to store in memory",
                  },
                },
              },
            },
          ],
        },
      }],
    },
    {
      schemaVersion: 1,
      slug: REFLECT_APP,
      name: "Hindsight Reflection",
      description: "Synthesize an answer across memories.",
      categories: ["ai"],
      branding: { logoUrl: "/brands/apps/api-key-generic.svg" },
      urlPatterns: [],
      methods: [{
        key: "default",
        transport: "plugin",
        auth: "none",
        ownershipModes: ["customer"],
        whenToUse: "Synthesize an answer across memories.",
        guidanceMd: "Uses the bank and credentials configured in the Hindsight Memory plugin.",
        riskTier: "S1",
        timeoutMs: REFLECT_TIMEOUT_MS,
        tools: {
          kind: "static",
          list: [
            {
              name: "hindsight_reflect",
              risk: "read",
              displayName: "Reflect on Memory",
              description:
                "Start a reflection with query. If pending, call this tool again with only the returned reflectionId until it finishes. Each poll waits for the same answer.",
              parametersSchema: {
                type: "object",
                oneOf: [{ required: ["query"] }, { required: ["reflectionId"] }],
                additionalProperties: false,
                properties: {
                  reflectionId: { type: "string", minLength: 1, description: "Pending reflection in this run" },
                  repository,
                  query: { type: "string", pattern: "\\S", description: "Question to answer from memory" },
                },
              },
            },
          ],
        },
      }],
    },
  ],
};

export default manifest;
