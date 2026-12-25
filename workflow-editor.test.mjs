import test from "node:test";
import assert from "node:assert/strict";
import { editSteps, initial, canLink } from "./ui/plan.mjs";
const end = { type: "condition", ifFalse: 4 },
  skip = { type: "condition", ifFalse: 3 },
  wait = initial("wait"),
  tag = initial("add_tag");
const steps = [skip, end, wait, tag];
test("insert, delete and reorder keep branch destinations including end", () => {
  const more = editSteps(steps, { to: 1, item: initial("condition") });
  assert.deepEqual(
    more.slice(0, 3).map((s) => s.ifFalse),
    [4, 5, 5],
  );
  assert.deepEqual(editSteps(more, { from: 1 }), steps);
  const moved = editSteps(steps, { from: 3, to: 1 });
  assert.equal(moved[0].ifFalse, 1);
  assert.equal(moved[2].ifFalse, 4);
  assert.equal(moved[1], tag);
  assert.equal(steps[0].ifFalse, 3);
});
test("target removal and backward reorders are atomic failures", () => {
  assert.throws(() => editSteps(steps, { from: 3 }), /No path/);
  assert.throws(() => editSteps(steps, { from: 0, to: 3 }), /No path/);
  assert.equal(steps[0], skip);
});
test("only condition handles accept forward targets or the end", () => {
  for (const [a, b] of [
    [0, 0],
    [1, 0],
    [2, 3],
    [0, 5],
    [0, 1.5],
  ])
    assert.ok(!canLink(steps, a, b));
  assert.ok(canLink(steps, 0, 1));
  assert.ok(canLink(steps, 1, 4));
});
test("respect step cap and stage placement", () => {
  assert.throws(
    () =>
      editSteps(
        Array.from({ length: 30 }, () => initial("wait")),
        { to: 0, item: tag },
      ),
    /30/,
  );
  assert.throws(
    () => editSteps([initial("move_stage")], { to: 1, item: tag }),
    /last/,
  );
});
