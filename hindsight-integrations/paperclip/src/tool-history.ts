interface RunEvent {
  seq: number;
  createdAt: string;
  companyId: string;
  agentId: string;
  runId: string;
  eventType: string;
  payload?: {
    prpEvent?: {
      itemId?: string;
      payload?: { item?: { type?: string } };
    };
  };
}

// Preserve Paperclip's tool payloads in event order. Shell commands and dynamic
// tool arguments live in different events, even within the same Codex turn.
function toolRecord(event: RunEvent): string | undefined {
  const { seq, createdAt, eventType } = event;
  const prp = event.payload?.prpEvent;
  const payload = prp?.payload;
  if (!payload) return;
  const item = payload.item;
  const execution = eventType === "tool.execution.started" || eventType === "tool.execution.completed";
  const toolItem = (eventType === "item.started" || eventType === "item.completed") &&
    (item?.type === "tool_use" || item?.type === "tool_result" || item?.type === "webSearch");
  if (!execution && !toolItem) return;
  return JSON.stringify({ seq, createdAt, eventType, itemId: prp?.itemId, data: execution ? payload : item });
}

export async function readToolHistory(
  port: number,
  companyId: string,
  agentId: string,
  runId: string,
): Promise<string[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9_-]+$/.test(runId)) {
    throw new Error("Invalid local Paperclip port or run ID");
  }
  const url = new URL(`http://127.0.0.1:${port}/api/heartbeat-runs/${runId}/events`);
  url.searchParams.set("limit", "500");
  const records: string[] = [];
  const signal = AbortSignal.timeout(15_000);
  let cursor = 0;
  for (;;) {
    url.searchParams.set("afterSeq", String(cursor));
    const response = await fetch(url.href, { signal, redirect: "error" });
    if (!response.ok) throw new Error("Paperclip event read failed");
    const events: unknown = await response.json();
    if (!Array.isArray(events)) throw new Error("Invalid event list");
    if (!events.length) return records;
    for (const event of events as RunEvent[]) {
      if (event.companyId !== companyId || event.agentId !== agentId || event.runId !== runId ||
          !Number.isSafeInteger(event.seq) || event.seq <= cursor) {
        throw new Error("Unexpected Paperclip event ownership or sequence");
      }
      cursor = event.seq;
      const record = toolRecord(event);
      if (record) records.push(record);
    }
  }
}
