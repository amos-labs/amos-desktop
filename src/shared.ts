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

export type LiveConversationItem = {
  kind: string;
  key: string;
  text?: string;
  status?: string;
  priorSharedIds?: ReadonlySet<string> | readonly string[];
};

function normalizeLiveText(text: string | undefined): string {
  return (text ?? "").trim().replace(/\s+/g, " ");
}

/**
 * Find the earliest persisted SharedThread event that already represents a
 * local optimistic item, consuming each event at most once so two identical
 * local items pair one-for-one with two persisted events. Events already
 * present when the item was created (priorSharedIds) can never match.
 */
export function matchLiveConversationEvent(
  sharedMessages: readonly SharedEvent[],
  expectedKind: string,
  normalizedText: string,
  consumedEventIds: ReadonlySet<string>,
  priorSharedIds?: ReadonlySet<string> | readonly string[],
): SharedEvent | undefined {
  const prior = priorSharedIds instanceof Set
    ? priorSharedIds
    : new Set(priorSharedIds ?? []);
  return sharedMessages.find(event =>
    event.kind === expectedKind &&
    !consumedEventIds.has(event.event_id) &&
    !prior.has(event.event_id) &&
    normalizeLiveText(event.text) === normalizedText,
  );
}

/**
 * Remove local optimistic items that SharedThread has already persisted, so
 * the same turn never renders twice. Pure: returns the exact same array
 * reference when nothing is pruned (and when the input is empty), so callers
 * can rely on React state identity to skip redundant re-renders and scroll
 * effects during unchanged 2.5s polls. Events already present when the item
 * was created (priorSharedIds) can never match; consumed event ids are tracked
 * one-for-one, so two identical local items pair with two persisted events.
 */
export function prunePersistedLiveItems<T extends LiveConversationItem>(
  items: T[],
  sharedMessages: readonly SharedEvent[],
): T[] {
  if (items.length === 0) return items;
  const consumedEventIds = new Set<string>();
  const kept: T[] = [];
  let pruned = false;
  for (const item of items) {
    if (item.kind !== "me" && item.kind !== "reply") {
      kept.push(item);
      continue;
    }
    if (item.kind === "reply" && item.status === undefined) {
      kept.push(item); // Streaming replies (no status yet) are never dropped.
      continue;
    }
    const expectedKind = item.kind === "me" ? "user" : "assistant";
    const match = matchLiveConversationEvent(
      sharedMessages,
      expectedKind,
      normalizeLiveText(item.text),
      consumedEventIds,
      item.priorSharedIds,
    );
    if (match) {
      consumedEventIds.add(match.event_id);
      pruned = true;
      continue; // Persisted copy is already visible in SharedThread.
    }
    kept.push(item);
  }
  return pruned ? kept : items;
}

/**
 * Which local log items must render live next to SharedThread.
 *
 * In shared Home/Work mode, optimistic local "me" and streaming "reply"
 * items are hidden once the SharedThread has persisted the matching
 * "user"/"assistant" event, so the same turn never renders twice while
 * tokens are still streaming. Empty "reply" bubbles (before the first
 * response.text.delta) are omitted so SharedThread's own
 * "AMOS is replying…" placeholder is not duplicated. Events already
 * present when the local item was created (priorSharedIds) can never
 * consume it, so repeated identical messages stay visible until a new
 * persisted event arrives.
 */
export function pendingLiveConversationItems<T extends LiveConversationItem>(
  items: readonly T[],
  sharedMessages: readonly SharedEvent[],
  sharedActive: boolean,
): T[] {
  if (!sharedActive) return [...items];
  const consumedEventIds = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    if (item.kind !== "me" && item.kind !== "reply") {
      kept.push(item);
      continue;
    }
    if (item.kind === "reply" && !(item.text && item.text.length > 0)) continue;
    const expectedKind = item.kind === "me" ? "user" : "assistant";
    const match = matchLiveConversationEvent(
      sharedMessages,
      expectedKind,
      normalizeLiveText(item.text),
      consumedEventIds,
      item.priorSharedIds,
    );
    if (match) {
      consumedEventIds.add(match.event_id);
      continue; // Persisted copy is already visible in SharedThread.
    }
    kept.push(item);
  }
  return kept;
}

/** True once streaming reply text has started arriving (hides "AMOS is replying…"). */
export function hasStreamingReplyText(items: readonly LiveConversationItem[]): boolean {
  return items.some(item => item.kind === "reply" && !item.status && Boolean(item.text && item.text.length > 0));
}
