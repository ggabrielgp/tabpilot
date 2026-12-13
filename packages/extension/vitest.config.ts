import { defineProject } from "vitest/config";

// Unit tests for browser-independent extension logic (no WXT runtime needed).
export default defineProject({
  test: { name: "extension", environment: "node", include: ["test/**/*.test.ts"] },
});
