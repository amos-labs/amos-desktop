import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveBargeInInterruption, shouldRequireWakePhrase, speechAction, VoiceFollowUp } from "../src/officeVoice.ts";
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

test("barge-in: an utterance while AMOS speaks or replies never needs the wake phrase", () => {
  // Wake phrase is required only for non-barge-in, non-follow-up, addressed-only speech.
  assert.equal(shouldRequireWakePhrase(true, false, false), true);
  assert.equal(shouldRequireWakePhrase(true, true, false), false);
  assert.equal(shouldRequireWakePhrase(true, false, true), false);
  assert.equal(shouldRequireWakePhrase(false, false, false), false);

  const snapshot = { startedAt: 5000, hold: { since: 5000 } as object | null,
    responseId: "resp-1", heardIndex: 3, wasSpeakingOrReplying: true };

  // Mid-speech barge-in without "Hey AMOS" resolves as an addressed message,
  // interrupts playback, never releases the hold, and reports what was heard.
  const mid = resolveBargeInInterruption({
    snapshot, transcript: { heard: true, text: "Wait, check Friday instead" },
    addressedOnly: true, followUpAllowed: false, stillReplying: true,
  });
  assert.equal(mid.kind, "action");
  assert.deepEqual(mid.action, { kind: "message", text: "Wait, check Friday instead" });
  assert.equal(mid.interrupt, true);
  assert.equal(mid.releaseHold, false);
  assert.equal(mid.discardResponseId, "resp-1");
  assert.deepEqual(mid.playbackInterrupted, { response_id: "resp-1", through_index: 3 });
  assert.equal(mid.cancelResponse, true);
  // Once the reply is no longer in flight there is nothing left to cancel.
  const done = resolveBargeInInterruption({
    snapshot, transcript: { heard: true, text: "Wait, check Friday instead" },
    addressedOnly: true, followUpAllowed: false, stillReplying: false,
  });
  assert.equal(done.cancelResponse, false);

  // Barge-in voice commands interrupt too, but "stop" cancels the reply itself.
  for (const [text, expected] of [
    ["AMOS, stop listening.", { kind: "stop" }],
    ["AMOS, open coding.", { kind: "coding" }],
    ["AMOS, use Bella’s voice.", { kind: "voice", voice: "af_bella" }],
  ] as const) {
    const resolution = resolveBargeInInterruption({
      snapshot, transcript: { heard: true, text },
      addressedOnly: true, followUpAllowed: false, stillReplying: true,
    });
    assert.equal(resolution.kind, "action");
    assert.deepEqual(resolution.action, expected);
    assert.equal(resolution.interrupt, true);
    assert.equal(resolution.releaseHold, false);
  }
  const stop = resolveBargeInInterruption({
    snapshot, transcript: { heard: true, text: "AMOS, stop listening." },
    addressedOnly: true, followUpAllowed: false, stillReplying: true,
  });
  assert.equal(stop.cancelResponse, false);
});

test("barge-in: empty or unintelligible audio resumes the held speech instead of interrupting", () => {
  const snapshot = { startedAt: 5000, hold: { since: 5000 } as object | null,
    responseId: "resp-1", heardIndex: 3, wasSpeakingOrReplying: true };
  for (const transcript of [{ heard: false }, { heard: true }, { heard: true, text: "   " }, { text: undefined }] as const) {
    const resolution = resolveBargeInInterruption({
      snapshot, transcript, addressedOnly: true, followUpAllowed: false, stillReplying: true,
    });
    assert.equal(resolution.kind, "empty");
    assert.equal(resolution.interrupt, false);
    assert.equal(resolution.releaseHold, true);
    assert.equal(resolution.discardResponseId, null);
    assert.equal(resolution.playbackInterrupted, null);
    assert.equal(resolution.cancelResponse, false);
  }
});

test("barge-in: ignored background noise outside a barge-in resumes without interrupting", () => {
  const snapshot = { startedAt: 5000, hold: null, responseId: null, heardIndex: 0, wasSpeakingOrReplying: false };
  const resolution = resolveBargeInInterruption({
    snapshot, transcript: { heard: true, text: "um the thing" },
    addressedOnly: true, followUpAllowed: false, stillReplying: false,
  });
  assert.equal(resolution.kind, "ignore");
  assert.deepEqual(resolution.action, { kind: "ignore" });
  assert.equal(resolution.interrupt, false);
  assert.equal(resolution.releaseHold, true);
  assert.equal(resolution.discardResponseId, null);
  assert.equal(resolution.cancelResponse, false);
});

test("discardReply(responseId) drops late frames and makes the captured hold a no-op", () => {
  let paused = 0;
  let resumed = 0;
  let now = 0;
  const scheduled: number[] = [];
  class Audio {
    state = "running";
    outputLatency = 0;
    baseLatency = 0;
    get currentTime() { return now; }
    createAnalyser() { return { connect() {} }; }
    createBuffer() { return { duration: 0.1, copyToChannel() {} }; }
    createBufferSource() {
      const source = { start(at: number) { scheduled.push(at); }, stop() {}, connect() {} };
      return source;
    }
    suspend() { this.state = "suspended"; paused += 1; return Promise.resolve(); }
    resume() { this.state = "running"; resumed += 1; return Promise.resolve(); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: Audio });
  const player = new VoicePlayer();
  const first = { response_id: "first", generation: 1, index: 0, pcm: "AAA=" };
  player.play(first);
  const hold = player.holdForSpeech();
  assert.ok(hold);
  assert.equal(paused, 1);
  player.discardReply("first");
  // The discarded reply's queued audio stopped and the suspended clock was released.
  assert.equal(resumed, 1);
  // Late frames for the discarded reply never schedule sound...
  player.play({ ...first, index: 1 });
  assert.equal(scheduled.length, 1);
  // ...and releasing the captured hold afterwards cannot resurrect discarded speech.
  now += 500;
  player.releaseSpeech(hold);
  assert.equal(resumed, 1);
  assert.equal(player.speaking(), false);
  // A fresh reply still plays normally.
  player.play({ response_id: "next", generation: 2, index: 0, pcm: "AAA=" });
  assert.equal(scheduled.length, 2);
  if (original) Object.defineProperty(globalThis, "AudioContext", original);
  else Reflect.deleteProperty(globalThis, "AudioContext");
});
