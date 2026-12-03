import { defineConfig } from "vitest/config";

// Run TypeScript sources only; compiled CommonJS copies under dist/ are not test inputs.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Synthesizing the backend stack stages Lambda assets; the first synth can exceed 5 s.
    testTimeout: 60_000,
  },
});
