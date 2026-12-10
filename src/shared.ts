export type SharedEvent = {
  event_id: string; conversation_id: string; kind: string; text?: string; supersedes?: string; target?: string;
};
export type EventPage = { more: boolean; events: { seq: number; event: SharedEvent }[] };
export type TenantOption = {
  tenant_id: string;
  tenant_name: string;
  tenant_slug?: string;
  role?: string;
};
export type SharedSession = {
  session_id: string;
  tenant_id: string;
  continuity_id: string;
  tenant_name?: string;
  tenants?: TenantOption[];
};
export type StartConversationReply = {
  session_id: string;
  tenant_id?: string;
  tenant_name?: string;
  continuity_id?: string;
  tenants?: TenantOption[];
  coding_stream_pending?: boolean;
};
export type SharedJob = { device_id: string; job_id: string; title?: string; status: string; reported_at: string };

const UUID_LIKE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|^[0-9a-f]{12,}$/i;

export function resolveCompanyDisplayName(
  shared: { tenant_id?: string; tenant_name?: string } | null,
  tenants: TenantOption[],
  activeTenantId?: string,
  activeTenantName?: string,
): string {
  const targetId = shared?.tenant_id || activeTenantId || "";
  const matched = targetId ? tenants.find(t => t.tenant_id === targetId) : undefined;
  const candidate = (
    shared?.tenant_name?.trim() ||
    matched?.tenant_name?.trim() ||
    activeTenantName?.trim() ||
    ""
  );
  if (candidate && !UUID_LIKE.test(candidate)) return candidate;
  if (targetId && !UUID_LIKE.test(targetId)) return targetId;
  return "";
}

export function formatConversationHeader(
  stream: "company" | "personal" | "coding" | null,
  shared: { tenant_id?: string; tenant_name?: string } | null,
  tenants: TenantOption[],
  activeTenantId?: string,
  activeTenantName?: string,
): string {
  if (!stream) return "AMOS";
  if (stream !== "company") return "Home";
  const company = resolveCompanyDisplayName(shared, tenants, activeTenantId, activeTenantName);
  return company ? `Work · ${company}` : "Work";
}

export function isCodingStreamFallbackError(error: string | null): boolean {
  if (!error) return false;
  return /hasn't enabled the Coding conversation yet|coding_conversation_id/i.test(error);
}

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
