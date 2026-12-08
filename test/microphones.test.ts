import { test } from "node:test";
import assert from "node:assert/strict";
import { matchMicrophone, savedMicrophone } from "../src/microphones.ts";

test("restore only valid saved choices and match a rotated device ID by a unique name", () => {
  const camera = { id: "old", label: "Logitech C930e" };
  const reconnected = { id: "new", label: camera.label };
  assert.deepEqual(savedMicrophone(JSON.stringify(camera)), camera);
  assert.equal(savedMicrophone("invalid"), null);
  assert.equal(savedMicrophone(null), null);
  assert.equal(matchMicrophone(camera, [camera, reconnected]), camera);
  assert.equal(matchMicrophone(camera, [reconnected]), reconnected);
  assert.equal(matchMicrophone(camera, [reconnected, { ...reconnected, id: "other" }]), undefined);
  assert.equal(matchMicrophone(camera, [{ id: "builtin", label: "Laptop mic" }]), undefined);
});
