import assert from "node:assert/strict";
import { test } from "node:test";
import { speechAction, VoiceFollowUp } from "../src/officeVoice.ts";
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
    createAnalyser() { return { connect() {} }; }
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

test("an invited reply opens one bounded follow-up after audible playback", () => {
  const window = new VoiceFollowUp();
  window.beginReply("typed");
  window.finishReply("typed", 1000);
  assert.equal(window.allows(1100), false);
  window.expectReply();
  window.beginReply("voice");
  window.finishReply("stale", 2000);
  assert.equal(window.allows(2100), false);
  window.finishReply("voice", 10000);
  assert.equal(window.allows(9999), false);
  assert.equal(window.allows(10001), true);
  assert.equal(window.allows(18001), false);
  window.reset();
  window.finishReply("voice", 20000);
  assert.equal(window.allows(20001), false);
});

test("a question beginning while the separate wake clip is transcribing is eligible", () => {
  const window = new VoiceFollowUp();
  window.openAfterCue(100, 2200);
  assert.equal(window.allows(99), false);
  assert.equal(window.allows(1600), true);
  assert.equal(window.allows(10201), false);
});

test("microphone protection follows scheduled sound, output latency and interrupted playback", t => {
  let now = 10;
  const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  class AudioClock {
    get currentTime() { return now; }
    outputLatency = 0.12;
    baseLatency = 0.02;
    createAnalyser() { return { connect() {} }; }
    createBuffer() { return { duration: 4, copyToChannel() {} }; }
    createBufferSource() { return { start() {}, stop() {}, connect() {} }; }
  }
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: AudioClock });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "AudioContext", original);
    else Reflect.deleteProperty(globalThis, "AudioContext");
  });
  const player = new VoicePlayer();
  const frame = { response_id: "speaker", generation: 1, index: 0, pcm: "AAA=" };
  player.play(frame);
  now = 14.3;
  assert.equal(player.speaking(), false);
  assert.equal(player.mayEcho(), true);
  now = 14.6;
  assert.equal(player.mayEcho(), false);
  player.play({ ...frame, index: 1 });
  now += 0.1;
  player.discardReply();
  assert.ok(player.echoRemainingMs() > 480 && player.echoRemainingMs() < 500);
  now += 0.6;
  assert.equal(player.mayEcho(), false);
});

test("near-end speech can pause the speaker and a stale hold cannot resume another reply", t => {
  let now = 1000;
  let paused = 0;
  let resumed = 0;
  t.mock.method(performance, "now", () => now);
  class Audio {
    currentTime = 0;
    createAnalyser() { return { connect() {}, getFloatTimeDomainData(samples: Float32Array) { samples.fill(0.2); } }; }
    createBuffer() { return {duration: 6, copyToChannel() {}}; }
    createBufferSource() { return {start() {}, stop() {}, connect() {}}; }
    async suspend() { paused++; }
    async resume() { resumed++; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: Audio });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "AudioContext", original);
    else Reflect.deleteProperty(globalThis, "AudioContext");
  });
  const player = new VoicePlayer();
  const frame = { response_id: "first", generation: 1, index: 0, pcm: "AAA=" };
  player.play(frame);
  for (let i = 0; i < 420; i++) {
    now += 10;
    assert.equal(player.micInput(0.005), "silence");
  }
  assert.equal(player.micInput(0.04), "pass");
  const hold = player.holdForSpeech();
  assert.ok(hold);
  assert.equal(paused, 1);
  assert.equal(player.micInput(0.04), "silence");
  now += 400;
  assert.equal(player.micInput(0.04), "pass");
  player.releaseSpeech(hold);
  assert.equal(resumed, 1);
  player.play({...frame, generation: 2, response_id: "next"});
  const next = player.holdForSpeech();
  player.releaseSpeech(hold);
  assert.equal(player.ownsHold(next), true);
  player.discardReply();
  assert.equal(resumed, 2);
});
