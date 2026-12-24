import test from "node:test";
import assert from "node:assert";
import { postUrl } from "./post.mjs";

test("builds a post URL from its title", () => {
  assert.strictEqual(postUrl("Hello, World!"), "/posts/hello-world");
});
