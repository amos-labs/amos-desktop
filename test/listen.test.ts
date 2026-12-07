import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechGate, toPcm24k } from "../src/listen.ts";

const RATE = 48000;
const BLOCK = 480; // 10 ms

function tone(level: number): Float32Array {
  const block = new Float32Array(BLOCK);
  for (let i = 0; i < BLOCK; i++) block[i] = level * Math.sin(i / 3);
  return block;
}

function run(plan: Array<[number, number]>, strict = false) {
  const clips: Float32Array[] = [];
  let starts = 0;
  let ends = 0;
  const gate = new SpeechGate(RATE, { start: () => starts++, end: () => ends++, clip: (c) => clips.push(c), strict: () => strict });
  for (const [level, ms] of plan) for (let t = 0; t < ms; t += 10) gate.feed(tone(level));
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
  assert.equal(starts, 1, "it does stop AMOS, as any sound would");
  assert.equal(ends, 1, "a short sound returns the indicator to listening");
  assert.equal(clips.length, 0);
});

test("while AMOS talks it takes a clearer voice to cut in", () => {
  assert.equal(run([[0.001, 1000], [0.025, 1000], [0.001, 1000]], true).starts, 0);
  assert.equal(run([[0.001, 1000], [0.025, 1000], [0.001, 1000]], false).starts, 1);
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
