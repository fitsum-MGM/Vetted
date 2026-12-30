import { test } from "node:test";
import assert from "node:assert/strict";
import { add, unstableCheck } from "../src/math.js";

test("adds numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("unstable check", () => {
  assert.equal(unstableCheck(), true);
});
