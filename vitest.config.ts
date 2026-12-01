import { configDefaults, defineConfig } from "vitest/config";

// Keep vitest out of fetched upstream sources (third_party/ ships its own
// Playwright specs) and build output.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "third_party/**", "build/**", "src-tauri/**"],
  },
});
