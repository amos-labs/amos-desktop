import { test } from "node:test";
import assert from "node:assert/strict";
import { Listener, SpeechGate, toPcm24k } from "../src/listen.ts";

const RATE = 48000;
const BLOCK = 480; // 10 ms

function tone(level: number): Float32Array {
  const block = new Float32Array(BLOCK);
  for (let i = 0; i < BLOCK; i++) block[i] = level * Math.sin(i / 3);
  return block;
}

function run(plan: Array<[number, number]>, suppress = false) {
  const clips: Float32Array[] = [];
  let starts = 0;
  let ends = 0;
  const gate = new SpeechGate(RATE, { start: () => starts++, end: () => ends++, clip: (c) => clips.push(c) });
  for (const [level, ms] of plan) for (let t = 0; t < ms; t += 10) gate.feed(tone(level), suppress);
  return { clips, starts, ends };
}

test("speech between quiet stretches becomes one clip with a lead-in", () => {
  const { clips, starts } = run([[0.001, 1000], [0.2, 1200], [0.001, 1200]]);
  assert.equal(starts, 1);
  assert.equal(clips.length, 1);
  const seconds = clips[0].length / RATE;
  // 1.2 s of speech, about 0.3 s before it and the 0.85 s of quiet that ended it
  assert.ok(seconds > 2.0 && seconds < 2.6, `clip was ${seconds}s`);
});

test("a click or cough is not sent", () => {
  const { clips, starts, ends } = run([[0.001, 1000], [0.3, 200], [0.001, 1500]]);
  assert.equal(starts, 1, "the brief sound crosses the onset threshold");
  assert.equal(ends, 1, "a short sound returns the indicator to listening");
  assert.equal(clips.length, 0);
});

test("playback suppression blocks even loud room audio", () => {
  assert.equal(run([[0.001, 1000], [0.65, 1000], [0.001, 1000]], true).starts, 0);
  assert.equal(run([[0.001, 1000], [0.65, 1000], [0.001, 1000]], false).starts, 1);
});

test("long speech is sent in parts", () => {
  const { clips } = run([[0.001, 500], [0.2, 70_000], [0.001, 1000]]);
  assert.equal(clips.length, 2);
});

test("audio is resampled to 24 kHz signed 16-bit little-endian", () => {
  const samples = new Float32Array(4800).fill(0.5);
  samples[0] = -1;
  const pcm = toPcm24k(samples, 48000);
  assert.equal(pcm.length, 2400 * 2);
  const view = new DataView(pcm.buffer);
  assert.equal(view.getInt16(0, true), -32767);
  assert.equal(view.getInt16(200, true), Math.round(0.5 * 32767));
});

test("quiet connected syllables reach transcription at native worklet block sizes", () => {
  for (const rate of [44100, 48000]) {
    const clips: Float32Array[] = [];
    const gate = new SpeechGate(rate, { start() {}, end() {}, clip: samples => clips.push(samples) });
    const feed = (ms: number, amplitude: number) => {
      for (let t = 0; t < ms; t += 128000 / rate) {
        gate.feed(Float32Array.from({ length: 128 }, (_, i) => amplitude * Math.sin(i / 3)));
      }
    };
    feed(500, 0.002);
    for (let syllable = 0; syllable < 7; syllable++) {
      feed(72, 0.03);
      feed(30, 0.003);
    }
    feed(1000, 0.002);
    assert.equal(clips.length, 1);
  }
});

test("an unplugged saved microphone never sends audio from the default input", async (t) => {
  let stopped = 0;
  let requests = 0;
  const states: string[] = [];
  const devices = {
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "internal", label: "Laptop" }],
    getUserMedia: async () => {
      requests++;
      return { getTracks: () => [{ stop: () => stopped++ }] };
    },
  };
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  const originalDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {
    async resume() {}
    async close() {}
  } });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  t.after(() => {
    if (originalAudio) Object.defineProperty(globalThis, "AudioContext", originalAudio);
    else Reflect.deleteProperty(globalThis, "AudioContext");
    if (originalDevices) Object.defineProperty(navigator, "mediaDevices", originalDevices);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  });
  const listener = new Listener({
    requestPermission: async () => {}, onSpeechStart() {}, onClip: () => assert.fail("wrong microphone sent audio"),
    onState: state => states.push(state), suppressInput: () => false,
  });
  await assert.rejects(listener.start({ id: "unplugged", label: "Webcam" }), /unavailable/);
  assert.equal(requests, 1);
  assert.equal(stopped, 1);
  assert.deepEqual(states, ["opening", "off"]);
});


test("speaker echo discards partial speech and lead-in, then accepts the next user turn", () => {
  const clips: Float32Array[] = [];
  let starts = 0;
  let ends = 0;
  const gate = new SpeechGate(RATE, { start: () => starts++, end: () => ends++,
    clip: samples => clips.push(samples) });
  const feed = (ms: number, value: number, suppress = false) => {
    for (let t = 0; t < ms; t += 10) gate.feed(new Float32Array(BLOCK).fill(value), suppress);
  };
  feed(280, 0.2);
  feed(1300, 0.6, true);
  feed(200, 0.4, true); // Acoustic tail after the last frame.
  feed(900, 0);
  assert.equal(clips.length, 0);
  assert.equal(starts, 1);
  assert.equal(ends, 1);
  feed(70, 0.15); // Buffered onset before the next playback chunk.
  feed(400, 0.5, true);
  feed(500, 0.08);
  feed(1000, 0);
  assert.equal(clips.length, 1);
  assert.ok(clips[0].every(sample => sample < 0.1));
});
