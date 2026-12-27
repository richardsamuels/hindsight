# @vectorize-io/hindsight-paperclip

Persistent long-term memory for Paperclip agents via [Hindsight](https://github.com/vectorize-io/hindsight).

Install once. Every agent in your Paperclip instance gets memory that persists across runs and restarts.

Whether that memory also persists across companies is a configuration choice, not a given: `bankGranularity` decides it, and the default keeps each company separate. See [Bank ID Format](#bank-id-format).

## What It Does

- **Before each run** — fetches the run's issue and recalls relevant memories on its title + description, caches them for the agent
- **After each comment** — retains the full comment body to Hindsight (durable record of both user and agent output)
- **Agent tools** — agents can search and read pages, recall and retain memories, and request reflection mid-run

## Installation

```bash
pnpm paperclipai plugin install @vectorize-io/hindsight-paperclip
```

Configure the endpoint and bank under **Settings → Plugins → Hindsight Memory**.
Approve the `connectors.provide` capability. Connect and assign each app separately.

- **Hindsight Memory** grants recall, retain, page search and page reading with a 10-second gateway timeout.
- **Hindsight Reflection** grants only `hindsight_reflect`. Paperclip allows 60 seconds.
  Each call waits up to 50 seconds. The worker keeps the original Hindsight
  request open for up to five minutes across calls.

When upgrading from 0.4.x, recreate the assignments on these connectors.
The old implicit tool connection does not grant access to either one.
For example, give the team Memory and assign Reflection only to the lead.
Both use the plugin's bank settings, API key and `enabledAgentIds` allowlist.
Automatic recall and comment retention still use the plugin settings independently.

## Prerequisites

Requires Paperclip **2026.1221.0 or newer**. Upgrading from an older plugin version? Open the plugin settings and pick the API key secret again: older versions saved the secret's name, and Paperclip now accepts only a reference chosen with the secret picker.

> ✨ **Recommended:** [Hindsight Cloud](https://ui.hindsight.ai) — sign up free, get an API key, and skip the self-hosting setup entirely.

**Self-hosting alternative** — run Hindsight locally:

```bash
pip install hindsight-all
export HINDSIGHT_API_LLM_API_KEY=your-openai-key
hindsight-api
```

## Configuration

| Field                | Default                    | Description                                                                                                                                                            |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hindsightApiUrl`    | `https://api.hindsight.ai` | Hindsight server URL (Cloud default; use `http://localhost:8888` for self-hosted)                                                                                      |
| `hindsightApiKeyRef` | —                          | Paperclip secret holding your Hindsight Cloud API key, chosen with the secret picker. Leave empty for self-hosted                                                      |
| `dynamicBankId`      | `true`                     | When `true`, bank ID is derived from `bankGranularity`. Set `false` and provide `bankId` to share one static memory bank across agents                                 |
| `bankId`             | —                          | Static bank ID used when `dynamicBankId` is `false`. All agents sharing this value read/write the same memory bank                                                     |
| `bankGranularity`    | `["company", "agent"]`     | Memory isolation when `dynamicBankId` is `true`: per company+agent, per company, or per agent. Add `"user"` for per-user memory isolation (useful for GDPR compliance) |
| `recallBudget`       | `mid`                      | `low` = fastest, `mid` = balanced, `high` = most thorough                                                                                                              |
| `requestTimeoutMs`   | `15000`                    | HTTP timeout for recall, retain and pages. Reflection has a separate five-minute limit.                                            |
| `captureToolHistory` | `false` | Capture raw tool calls and results for all enabled agents |
| `paperclipPort` | `3100` | Local Paperclip port for tool history |
| `autoRetain`         | `true`                     | Automatically retain the full body of every issue comment. Set `false` to turn comment retention off                                                                   |
| `enabledAgentIds`    | —                          | Restrict memory access to these agent IDs only. Leave empty to enable for all agents (default)                                                                         |

## Bank ID Format

```
paperclip::{companyId}::{agentId}                  ← default (company + agent granularity)
paperclip::{companyId}                             ← company granularity (shared across agents)
paperclip::{agentId}                               ← agent granularity (agent memory across companies)
paperclip::{companyId}::{agentId}::user::{userId}  ← user granularity (per-user isolation, GDPR-friendly)
{bankId}                                           ← static shared bank (dynamicBankId = false)
```

## Agent Tools

Agents can call these tools directly during a run:

**`hindsight_recall(query)`** — search memory for relevant context. Called automatically at run start; agents can also call it mid-run for targeted queries. The run-start result is reused only when the agent asks the same query; any other query triggers a live recall.

**`hindsight_search_pages(query)`** — find reference pages by topic in the same bank as recall. Each match includes a name, snippet and `pageId`.

**`hindsight_read_page(pageId)`** — use an ID from search to read the full Markdown body. Both page tools are read-only and belong to Hindsight Memory. They work independently of Hindsight Reflection.

**`hindsight_reflect(query)`** — ask a nonblank question when you need a conclusion across memories. Use `hindsight_recall` to inspect individual matches. Reflect runs only when called and always queries the same configured bank as recall, even if recall has a cached result.

When a response says reflection is pending, immediately call the same tool
with only the supplied `reflectionId`. Repeat until you receive the answer or
an error. Each poll waits on the same request. The worker keeps up to 32
requests and unread results in memory. Only the original agent run can
collect its answer. Results expire two minutes after completion or on delivery.
After a worker restart, submit the original question again.

For example, `hindsight_reflect({"query": "Why did we stagger backups?"})` might return “Simultaneous backups slowed writes, so we split them into two windows.”

**`hindsight_retain(content)`** — store a fact or decision immediately, without waiting for run end.

## How It Works

```
agent.run.started
  └─ fetch issue via ctx.issues.get
       └─ recall(issueTitle + description) → cached in plugin state for the run

agent running…
  ├─ hindsight_search_pages(query) → find reference pages
  ├─ hindsight_read_page(pageId) → read a page
  ├─ hindsight_recall(query) → cached context if query matches run start, otherwise live recall
  ├─ hindsight_reflect(query) → synthesizes an answer on demand
  └─ hindsight_retain(content) → stores immediately

issue.comment.created
  └─ retain(full comment body via ctx.issues.listComments)
       └─ bank attribution: agent comment author when present; otherwise issue assignee

agent.run.finished / agent.run.failed / agent.run.cancelled
  └─ optionally retain tool events for all enabled agents
```

### Repository scope

The plugin reads project workspaces with `project.workspaces.read`. A single GitHub repository supplies a lowercase `repo:owner/name` tag. Comments, explicit notes and tool histories also carry source and agent tags, plus an issue tag when available. Consolidation groups facts by repository alone, across agents and runs.

A missing or ambiguous binding leaves records untagged. An explicit conflicting GitHub target in a tool call also leaves that run’s tool history untagged. Arbitrary shell scripts can change checkouts without exposing a target. Use one repository per issue and verify the destination before proposing changes.

Recall, reflection and page tools default to the run’s repository when resolved. Pass `repository: "owner/name"` to select one explicitly or `repository: "shared"` for untagged context. Use only the reflection ID when polling. Without a repository, an unassigned review can search the whole bank. These filters organize evidence within a shared bank. They grant no access control.

Scope each repository page with its single `repo:owner/name` tag. Existing documents need explicit attribution before they can contribute. Changing tags rebuilds affected observations.

### Optional raw tool history

Turn on **Capture tool history** to include every current and future agent allowed by `enabledAgentIds`. When upgrading from 0.7, enable this switch explicitly. The previous per-agent list has no effect. Comment retention has a separate switch, `autoRetain`.

On success, failure, timeout or cancellation the plugin reads the local Paperclip events API on `127.0.0.1` without credentials. This requires a local instance that permits those reads. It stores one document per run with tool activity, keyed by `paperclip-tools-<runId>`. No historical import runs on activation. If event retrieval fails, check the plugin logs. There is no automatic replay.

**Tool inputs and results can contain credentials, source code and private data.** The plugin preserves the values Paperclip returns, including any existing truncation or redaction. It performs no additional scanning. The bank and its configured model providers can receive this data. Chat and reasoning events are excluded.

The bundled plugin manifest declares the `issues.read` and `issue.comments.read` capabilities needed by the new SDK calls, so Paperclip may prompt for these on first install or upgrade.

By default, memory is keyed to `companyId` + `agentId`, and never to the Paperclip session or run ID, so it survives across any number of runs. `bankGranularity` controls which of those parts the key is built from; the optional tool history uses the run ID as part of its document ID.

For a read-only compatibility check, set `PAPERCLIP_TEST_RUN_ID` to a local run with tool activity and run `npm test`. The live test uses port 3100 and never sends events to Hindsight.

## Development

```bash
npm install
npm run build
npm test
```

Local install into a running Paperclip instance:

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/install \
  -H "Content-Type: application/json" \
  -d '{"packageName":"/absolute/path/to/hindsight-integrations/paperclip","isLocalPath":true}'
```
