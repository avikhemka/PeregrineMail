import { configDefaults, defineConfig } from "vitest/config";

// Keep vitest out of fetched upstream sources (third_party/ ships its own
// Playwright specs), build output and agent worktrees (.claude/worktrees).
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify("test"), __APP_COMMIT__: JSON.stringify("") },
  test: {
    exclude: [...configDefaults.exclude, "third_party/**", "build/**", "src-tauri/**", ".claude/**"],
  },
});
