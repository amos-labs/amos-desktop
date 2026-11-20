import { test } from "node:test";
import assert from "node:assert/strict";
import { hostedRestore } from "../src/hosted.ts";

test("creating a launch session never reads credentials, including after an earlier signed-in launch", async () => {
  let reads = 0;
  const load = async () => { reads++; return { signed_in: true }; };
  const first = hostedRestore(load);
  assert.equal(reads, 0);
  await first(); // Explicit hosted choice.
  assert.equal(reads, 1);
  const nextLaunch = hostedRestore(load);
  assert.equal(reads, 1, "a previous choice must not restore credentials at the next launch");
  await nextLaunch();
  assert.equal(reads, 2);
});

test("repeated explicit hosted choices share one restore and preserve the saved session", async () => {
  let reads = 0;
  let finish!: (value: { signed_in: boolean }) => void;
  const restore = hostedRestore(() => {
    reads++;
    return new Promise((resolve) => { finish = resolve; });
  });
  const first = restore();
  assert.equal(restore(), first);
  assert.equal(reads, 1);
  finish({ signed_in: true });
  assert.deepEqual(await first, { signed_in: true });
  assert.deepEqual(await restore(), { signed_in: true });
  assert.equal(reads, 1);
});

test("a failed restore does not retry until another explicit hosted choice", async () => {
  let reads = 0;
  const restore = hostedRestore(async () => {
    reads++;
    if (reads === 1) throw new Error("access declined");
    return { signed_in: false };
  });
  await assert.rejects(restore(), /access declined/);
  assert.equal(reads, 1);
  assert.deepEqual(await restore(), { signed_in: false });
  assert.equal(reads, 2);
});
