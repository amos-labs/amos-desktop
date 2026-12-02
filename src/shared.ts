export type SharedEvent = {
  event_id: string; conversation_id: string; kind: string; text?: string; supersedes?: string; target?: string;
};
export type EventPage = { more: boolean; events: { seq: number; event: SharedEvent }[] };
export type SharedSession = { session_id: string; tenant_id: string; continuity_id: string };
export type SharedJob = { device_id: string; job_id: string; title?: string; status: string; reported_at: string };

export function emptyJournal() {
  return { after: 0, messages: new Map<string, SharedEvent>(), forgotten: new Set<string>() };
}

// Publish only after the last page, so offline forgets take effect before first display.
export async function catchUp(previous: ReturnType<typeof emptyJournal>, scope: string,
  fetchPage: (after: number) => Promise<EventPage>) {
  const next = { after: previous.after, messages: new Map(previous.messages), forgotten: new Set(previous.forgotten) };
  for (;;) {
    const page = await fetchPage(next.after);
    if (page.more && !page.events.length) throw Error("Shared history returned an empty continuation.");
    for (const {seq, event} of page.events) {
      if (event.conversation_id !== scope || !Number.isSafeInteger(seq) || seq <= next.after)
        throw Error("Unexpected conversation or sequence in shared history.");
      next.after = seq;
      if (event.kind === "forget" || event.kind === "forgotten") {
        const id = event.target || event.event_id;
        next.forgotten.add(id);
        next.messages.delete(id);
      } else if ((event.kind === "user" || event.kind === "assistant") && !next.forgotten.has(event.event_id)) {
        next.messages.set(event.event_id, event);
      }
    }
    if (!page.more) return next;
  }
}

export function visibleMessages(journal: ReturnType<typeof emptyJournal>) {
  const rows = [...journal.messages.values()];
  const replaced = new Set(rows.filter(row => row.kind === "assistant" && row.supersedes).map(row => row.supersedes));
  return rows.filter(row => !replaced.has(row.event_id));
}
