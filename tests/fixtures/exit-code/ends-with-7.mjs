// Fixture for tests/0014-repo-hygiene (D-CI-EXITCODE-1): the test file process itself ends with exit code 7.
// The name has no .test.mjs suffix, so the "tests/**/*.test.mjs" glob of the v2 unit step does not run it.
import { test } from "node:test";

test("the file process ends with exit code 7", () => {
  process.exit(7);
});
