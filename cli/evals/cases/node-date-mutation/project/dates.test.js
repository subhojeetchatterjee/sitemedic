const test = require("node:test");
const assert = require("node:assert");
const { dueDates } = require("./dates");

test("each due date counts from the issue date", () => {
  const issued = new Date("2026-01-01T00:00:00Z");
  assert.deepStrictEqual(dueDates(issued, [7, 30]), ["2026-01-08", "2026-01-31"]);
  assert.strictEqual(issued.toISOString().slice(0, 10), "2026-01-01");
});
