// Fixture for tests/0014-repo-hygiene (D-CI-EXITCODE-1): one ordinary failing test; the file process ends by itself.
// The name has no .test.mjs suffix, so the "tests/**/*.test.mjs" glob of the v2 unit step does not run it.
import { test } from "node:test";
import assert from "node:assert/strict";

test("an ordinary failing assertion", () => {
  assert.equal(1, 2);
});
