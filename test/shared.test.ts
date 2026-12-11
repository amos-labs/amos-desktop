import assert from "node:assert/strict";
import test from "node:test";
import {
  catchUp,
  emptyJournal,
  formatConversationHeader,
  hasStreamingReplyText,
  isCodingStreamFallbackError,
  pendingLiveConversationItems,
  prunePersistedLiveItems,
  visibleMessages,
} from "../src/shared.ts";
const stream = "company";
function row(seq: number, kind: string, text: string, more = {}) {
  return {seq, event: {event_id: String(seq), conversation_id: stream, text, kind, ...more}};
}
test("resume across pages applies corrections and remote forgets before publishing", async () => {
  const old = await catchUp(emptyJournal(), stream, async () => ({more:false, events:[
    row(1,"user","Friday"), row(2,"assistant","First draft")
  ]}));
  const next = await catchUp(old, stream, async after => after === 2 ? {more:true,events:[
    row(4,"user","Tuesday",{supersedes:"1"}), row(7,"assistant","Revised draft",{supersedes:"2"})
  ]} : {more:false,events:[row(10,"forget","",{target:"1"})]});
  assert.deepEqual(visibleMessages(next).map(e=>e.text), ["Tuesday","Revised draft"]);
  assert.equal(next.after,10);
  assert.equal(old.after,2);
  const repeat = await catchUp(next,stream,async()=>({more:false,events:[]}));
  assert.deepEqual(visibleMessages(repeat),visibleMessages(next));
});
test("an invalid page leaves previously accepted history intact", async () => {
  const old = emptyJournal();
  for (const page of [{more:true,events:[]}, {more:false,events:[row(2,"user","wrong",{conversation_id:"personal"})]},
    {more:false,events:[row(1,"user","a"),row(1,"user","b")]}]) {
    await assert.rejects(catchUp(old,stream,async()=>page));
    assert.equal(old.messages.size,0);
  }
});

test("work header displays resolved company name instead of raw UUID prefix", () => {
  const rawUuid = "426b4297-73f3-45df-936a-dee3c263fa1b";
  assert.equal(
    formatConversationHeader("company", { tenant_id: rawUuid }, []),
    "Work",
  );
  assert.equal(
    formatConversationHeader(
      "company",
      { tenant_id: rawUuid, tenant_name: "Amos Labs" },
      [],
    ),
    "Work · Amos Labs",
  );
  assert.equal(
    formatConversationHeader(
      "company",
      { tenant_id: rawUuid },
      [{ tenant_id: rawUuid, tenant_name: "Northwind Studio" }],
    ),
    "Work · Northwind Studio",
  );
  assert.equal(formatConversationHeader("personal", { tenant_id: rawUuid }, []), "Home");
  assert.equal(formatConversationHeader(null, null, []), "AMOS");
});

test("coding stream fallback classifier recognizes missing server coding_conversation_id", () => {
  assert.equal(
    isCodingStreamFallbackError("This AMOS server hasn't enabled the Coding conversation yet. Local coding is available."),
    true,
  );
  assert.equal(isCodingStreamFallbackError("Sign-in unavailable (HTTP 401)"), false);
  assert.equal(isCodingStreamFallbackError(null), false);
});

const event = (event_id: string, kind: string, text?: string) =>
  ({event_id, conversation_id: stream, kind, ...(text === undefined ? {} : {text})});

test("non-shared mode keeps every local log item unfiltered", () => {
  const items = [{kind:"me", key:"1", text:"Yes"}, {kind:"reply", key:"2", text:"Hi"}, {kind:"activity", key:"3", text:"boot"}];
  assert.deepEqual(pendingLiveConversationItems(items, [], false), items);
});

test("shared mode streams live me/reply text and hides the empty reply placeholder", () => {
  const items = [
    {kind:"me", key:"1", text:"What is the status?"},
    {kind:"activity", key:"2", text:"connecting"},
    {kind:"reply", key:"3", text:""},
  ];
  // Before the first delta, the empty reply bubble is omitted entirely.
  const before = pendingLiveConversationItems(items, [], true);
  assert.deepEqual(before.map(i=>i.key), ["1","2"]);
  assert.equal(hasStreamingReplyText(before), false);
  // The first delta makes the reply visible live, beside the user bubble.
  items[2].text = "It is on track";
  const during = pendingLiveConversationItems(items, [], true);
  assert.deepEqual(during.map(i=>i.key), ["1","2","3"]);
  assert.equal(hasStreamingReplyText(during), true);
  // A finalized (status set) reply no longer suppresses the placeholder logic.
  items[2].status = "interrupted";
  assert.equal(hasStreamingReplyText(pendingLiveConversationItems(items, [], true)), false);
});

test("shared mode deduplicates local items once SharedThread catches up", () => {
  const me = {kind:"me", key:"1", text:"What is the status?"};
  const reply = {kind:"reply", key:"2", text:"It is on track", status:"done" as const};
  const activity = {kind:"activity", key:"3", text:"connecting"};
  // Partial catch-up: the persisted user event hides the local bubble,
  // while the streaming reply stays visible.
  const partial = pendingLiveConversationItems([me, reply, activity], [event("e1","user","What is the status?")], true);
  assert.deepEqual(partial.map(i=>i.key), ["2","3"]);
  // Full catch-up (whitespace-tolerant): the local reply is deduplicated too.
  const full = pendingLiveConversationItems(
    [me, reply],
    [event("e1","user","  What is  the status? "), event("e2","assistant","It is on track")],
    true,
  );
  assert.deepEqual(full, []);
});

test("repeated identical messages stay visible until a new persisted event arrives", () => {
  const prior = new Set(["e1"]);
  const old = event("e1","user","Yes");
  const first = {kind:"me", key:"1", text:"Yes", priorSharedIds: prior};
  // The historical "Yes" event can never consume the new local bubble.
  assert.deepEqual(pendingLiveConversationItems([first], [old], true).map(i=>i.key), ["1"]);
  // A new persisted event consumes exactly one local item.
  const fresh = event("e2","user","Yes");
  assert.deepEqual(pendingLiveConversationItems([first], [old, fresh], true), []);
  // Back-to-back identical local items pair one-for-one with persisted events:
  // with only one new event, the first local item is pruned and the second stays live.
  const second = {kind:"me", key:"2", text:"Yes", priorSharedIds: new Set(["e1","e2"])};
  const live = pendingLiveConversationItems([first, second], [old, fresh], true);
  assert.deepEqual(live.map(i=>i.key), ["2"]);
  // Once a second persisted event arrives, both are deduplicated with no leftovers.
  assert.deepEqual(
    pendingLiveConversationItems([first, second], [old, fresh, event("e3","user","Yes")], true),
    [],
  );
});

test("non-conversation items always render alongside the SharedThread", () => {
  const items = [
    {kind:"activity", key:"1", text:"syncing"},
    {kind:"approval", key:"2", text:"approve?"},
    {kind:"note", key:"3", text:"remembered"},
    {kind:"me", key:"4", text:"Yes"},
  ];
  assert.deepEqual(
    pendingLiveConversationItems(items, [event("e1","user","Yes")], true).map(i=>i.key),
    ["1","2","3"],
  );
});

test("prunePersistedLiveItems keeps the exact array reference when nothing is pruned", () => {
  // Empty item lists are returned untouched so empty 2.5s polls never
  // allocate a new array (which would retrigger scroll-to-bottom effects).
  const empty: {kind:string; key:string; text?:string}[] = [];
  assert.equal(prunePersistedLiveItems(empty, []), empty);
  assert.equal(prunePersistedLiveItems(empty, [event("e1","user","Yes")]), empty);

  // No matching persisted events: the very same reference comes back.
  const items = [
    {kind:"me", key:"1", text:"What is the status?", priorSharedIds:new Set(["e1"])},
    {kind:"reply", key:"2", text:"It is on track", status:"done" as const},
    {kind:"activity", key:"3", label:"syncing"},
  ];
  assert.equal(prunePersistedLiveItems(items, []), items);
  assert.equal(
    prunePersistedLiveItems(items, [event("e1","user","Yes"), event("e2","assistant","Something else")]),
    items,
  );

  // Streaming replies (no status yet) are never dropped, and with only those
  // present nothing is pruned, so the reference is preserved.
  const streaming = [{kind:"reply", key:"1", text:"partial answer"}];
  assert.equal(
    prunePersistedLiveItems(streaming, [event("e2","assistant","partial answer")]),
    streaming,
  );

  // When something IS pruned a new array with the survivors is returned.
  const pruned = prunePersistedLiveItems(
    [{kind:"me", key:"1", text:"Yes"}, {kind:"activity", key:"2", label:"syncing"}],
    [event("e9","user","Yes")],
  );
  assert.notEqual(pruned, items);
  assert.deepEqual(pruned.map(i=>i.key), ["2"]);
});

test("seen shared event ids are preserved across empty polls (hidden window) so repeated turns are not pruned prematurely", () => {
  // Mirrors handleSharedMessages: sharedEventIdsRef accumulates seen event ids
  // across every poll instead of being replaced by the latest poll's list.
  // When the window is minimized/hidden, SharedThread emits onMessages([]).
  const accumulate = (seen: Set<string>, messages: {event_id:string}[]) => {
    const next = new Set([...seen, ...messages.map(m => m.event_id)]);
    return next;
  };

  let seen = new Set<string>();
  // A visible poll persists the historical "Yes" turn.
  const first = [event("e1","user","Yes")];
  seen = accumulate(seen, first);
  assert.deepEqual([...seen], ["e1"]);

  // The window is hidden: SharedThread emits an empty list. The seen ids must
  // survive, otherwise a repeated turn would forget its priorSharedIds.
  seen = accumulate(seen, []);
  assert.deepEqual([...seen], ["e1"], "empty polls must not wipe shared event ids");

  // A repeated "Yes" spoken while hidden carries the preserved ids, so the old
  // persisted "Yes" event can never consume the new local bubble.
  const repeated = {kind:"me", key:"1", text:"Yes", priorSharedIds:seen};
  assert.deepEqual(
    prunePersistedLiveItems([repeated], first).map(i=>i.key),
    ["1"],
    "the historical event must not prune the repeated turn",
  );

  // Once a genuinely new persisted event arrives, exactly one local item is pruned.
  seen = accumulate(seen, [event("e2","user","Yes")]);
  assert.deepEqual(
    prunePersistedLiveItems([repeated], [...first, event("e2","user","Yes")]).map(i=>i.key),
    [],
  );
});
