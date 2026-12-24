const test = require("node:test");
const assert = require("node:assert");
const { displayName } = require("./users");

test("display names are upper-cased", async () => {
  assert.strictEqual(await displayName(1), "ADA");
  assert.strictEqual(await displayName(3), "UNKNOWN");
});
