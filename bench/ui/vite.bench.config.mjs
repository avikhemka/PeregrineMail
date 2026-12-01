// Production build for the UI budget run: production React, minified, but with the
// dev-only latency hooks (__pgKeyTimings, __pgComposerOpen, __pgAutocompleteTimings)
// switched on. Output goes to build/bench-dist so dist/ (Tauri's frontendDist) is untouched.
import { defineConfig, mergeConfig } from "vite";
import base from "../../vite.config.ts";

export default defineConfig((env) =>
  mergeConfig(typeof base === "function" ? base(env) : base, {
    // BENCH_SRC_ROOT: build a snapshot of the sources (scripts/bench.sh --snapshot).
    root: process.env.BENCH_SRC_ROOT || new URL("../..", import.meta.url).pathname,
    logLevel: "warn",
    define: { "import.meta.env.DEV": "true" },
    build: { outDir: process.env.BENCH_DIST || new URL("../../build/bench-dist", import.meta.url).pathname, emptyOutDir: true, reportCompressedSize: false },
  }),
);
