const test = require("node:test");
const assert = require("node:assert");
const { paginate } = require("./paginate");

test("returns one page of results", () => {
  const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const p = paginate(all, 2, 3);
  assert.deepStrictEqual(p.items, [4, 5, 6]);
  assert.strictEqual(p.pages, 4);
});
