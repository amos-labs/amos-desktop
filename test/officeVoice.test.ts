import assert from "node:assert/strict";
import { test } from "node:test";
import { speechAction } from "../src/officeVoice.ts";
import { VoicePlayer } from "../src/voice.ts";

test("only addressed office speech becomes a message, and a name alone opens the next turn", () => {
  assert.deepEqual(speechAction("Send the report to Morgan", true), { kind: "ignore" });
  assert.deepEqual(speechAction("Hey AMOS?", true), { kind: "wake" });
  assert.deepEqual(speechAction("Hey, AMOS!", true), { kind: "wake" });
  assert.deepEqual(speechAction("Hey, AMOS, what's on my schedule?", true), { kind: "message", text: "what's on my schedule?" });
  assert.deepEqual(speechAction("What's next?", false), { kind: "message", text: "What's next?" });
  assert.deepEqual(speechAction("Amosville is lovely", true), { kind: "ignore" });
});

test("local voice commands require exact intent and never start a coding job", () => {
  assert.deepEqual(speechAction("AMOS, stop listening.", true), { kind: "stop" });
  assert.deepEqual(speechAction("AMOS, open coding.", true), { kind: "coding" });
  assert.deepEqual(speechAction("AMOS, draft a coding task: Review our sign-in form.", true), { kind: "codingDraft", text: "Review our sign-in form." });
  for (const [name, id] of [["Amos","Amos"],["Ames","Ames"],["Ryan","Ryan"],["Bella","af_bella"],["George","bm_george"]]) {
    assert.deepEqual(speechAction("AMOS, use " + name + "’s voice.", true), {kind:"voice", voice:id});
  }
  assert.equal(speechAction("Tell me how to stop listening.", false).kind, "message");
});

test("late frames cannot restart an interrupted reply or mute a fresh session", () => {
  const scheduled: unknown[] = [];
  class FakeAudio {
    currentTime = 1;
    createBuffer() { return {duration: 0.1, copyToChannel() {}}; }
    createBufferSource() { return {start() {scheduled.push(1);}, stop() {}, connect() {}}; }
  }
  Object.assign(globalThis, {AudioContext: FakeAudio});
  const player = new VoicePlayer();
  const frame = {response_id:"first", generation:8, index:0, pcm:"AAA="};
  player.play(frame); player.discardReply(); player.play({...frame,index:1});
  assert.equal(scheduled.length,1);
  player.resetSession();
  player.play({...frame,generation:1,response_id:"second"});
  player.interrupted(0);
  assert.equal(player.speaking(),true);
  assert.equal(scheduled.length,2);
});
