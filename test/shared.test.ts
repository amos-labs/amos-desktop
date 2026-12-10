import assert from "node:assert/strict";
import test from "node:test";
import {
  catchUp,
  emptyJournal,
  formatConversationHeader,
  isCodingStreamFallbackError,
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
