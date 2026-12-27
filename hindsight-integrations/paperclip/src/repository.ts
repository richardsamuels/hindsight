import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";

type Issue = NonNullable<Awaited<ReturnType<PluginContext["issues"]["get"]>>>;
type Run = Pick<ToolRunContext, "companyId" | "runId" | "projectId">;
const REPO_PATTERN = "^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$";

export function githubRepo(url?: string | null): string | undefined {
  const match = url?.trim().match(/^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w-]+\/[\w.-]+)\/?(?:[?#].*)?$/i);
  const name = match?.[1].replace(/\.git$/i, "").toLowerCase();
  return name && new RegExp(REPO_PATTERN).test(name) ? name : undefined;
}

export async function projectRepo(ctx: PluginContext, companyId: string, projectId?: string | null, issue?: Issue) {
  if (!projectId || issue?.workspacePendingSelection ||
      issue?.mentionedProjects?.some(p => p.id !== projectId)) return;
  try {
    const workspaces = await ctx.projects.listWorkspaces(projectId, companyId);
    const execution = issue?.currentExecutionWorkspace;
    const selected = issue?.projectWorkspaceId ?? execution?.projectWorkspaceId;
    if (selected && !workspaces.some(w => w.id === selected)) return;
    if (execution?.projectId && execution.projectId !== projectId) return;
    const repos = new Set(workspaces.map(w => githubRepo(w.repoUrl)));
    if (execution?.repoUrl) repos.add(githubRepo(execution.repoUrl));
    if (repos.size === 1) return [...repos][0];
  } catch {
    ctx.logger.warn("Could not resolve repository for project", { projectId });
  }
}

export function repoKey(runId: string) {
  return { scopeKind: "run" as const, scopeId: runId, stateKey: "repository" };
}

export async function runRepo(ctx: PluginContext, run: Run, issueId?: string) {
  const cached = run.runId ? await ctx.state.get(repoKey(run.runId)) : null;
  if (typeof cached === "string") return cached || undefined;
  const issue = issueId ? await ctx.issues.get(issueId, run.companyId).catch(() => null) : null;
  return projectRepo(ctx, run.companyId, issue?.projectId ?? run.projectId, issue ?? undefined);
}

export function readScope(params: unknown, repo?: string): string | undefined {
  const selection = (params as { repository?: unknown } | null)?.repository;
  if (selection === undefined) return repo;
  if (selection === "shared") return "shared";
  if (typeof selection !== "string" || !new RegExp(REPO_PATTERN).test(selection)) {
    throw new Error("Use owner/repository or shared");
  }
  return selection.toLowerCase();
}

export function filter(repo?: string) {
  if (!repo) return {};
  if (repo === "shared") return { tags: [], tags_match: "exact" };
  return { tags: ["repo:" + repo], tags_match: "all_strict" };
}

export function attribution(repo: string, source: string, metadata: Record<string, string>) {
  const tag = "repo:" + repo;
  const tags = [tag, "source:" + source, "agent:" + metadata.agentId];
  if (metadata.issueId) tags.push("issue:" + metadata.issueId);
  return { tags, observation_scopes: [[tag]] };
}

// A checkout is evidence of the intended target, but a tool can explicitly
// target another repository. Keep the whole history out of either scope then.
export function hasOtherTarget(records: string[], repo: string) {
  for (const line of records) {
    const { eventType, data } = JSON.parse(line);
    const input = eventType.startsWith("tool.execution.") ? data.name : data.type === "tool_use" ? data.input : null;
    if (!input) continue;
    const args = input.arguments ?? input.parameters ?? input;
    if (typeof args.owner === "string" && typeof args.repo === "string" &&
        `${args.owner}/${args.repo}`.toLowerCase() !== repo) return true;
    const text = typeof input === "string" ? input : JSON.stringify(input);
    const targets = /(?:github\.com[:/](?:repos\/)?|(?:--repo|-R)[=\s]+)([\w-]+\/[\w.-]+)/gi;
    for (const match of text.matchAll(targets)) {
      if (match[1].replace(/\.git$/i, "").toLowerCase() !== repo) return true;
    }
  }
  return false;
}
