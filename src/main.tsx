// B4: the first import sends `bootstrap`; React mounts once its reply is in, with the first
// frame's data seeded, so launch paints real rows directly (no splash → skeleton → rows).
import "./lib/bootStart";
import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import { App, Onboarding } from "./app/App";
import { applyCachedLayout } from "./features/settings/layout";
import { applyCachedTheme } from "./features/settings/theme";
import { loadSettings, seedSettings } from "./features/settings/store";
import { refreshSplits, seedSplits } from "./features/splits/useSplits";
import { bootReady, mark, seedSafely } from "./lib/boot";
import { firstRows, installLaunchMark } from "./lib/launchMark";
import { preloadAllAtIdle } from "./lib/lazy";
import { installLogForwarding } from "./lib/logForward";
import { installTimings } from "./lib/timings";
import { installTooltips } from "./app/tooltip";

// SET-3: theme (and sidebar layout) attributes before the first paint; then the real settings
// (theme, layout, shortcut overrides) arrive with the boot reply and are applied before React mounts.
installLogForwarding();
applyCachedTheme();
applyCachedLayout();
// Hover tooltips with the shortcut (data-tip / data-cmd): delegated listeners, nothing per control.
installTooltips();

void bootReady()
  .catch(() => null)
  .then(async (boot) => {
    if (boot?.settings) seedSafely("settings", () => seedSettings(boot.settings!), () => void loadSettings());
    else void loadSettings();
    if (boot?.splits) {
      seedSafely("splits", () => seedSplits(boot.splits!));
      // Catch up on changes between the boot read (and its counts) and the live listener.
      setTimeout(() => void refreshSplits(), 300);
    }
    if (boot?.debugTimings) {
      seedSafely("timings", installTimings);
      seedSafely("launch mark", installLaunchMark);
    }
    const firstRun = !!boot && boot.accounts.length === 0;
    // First run: the onboarding chunk is the first screen, so load it before mounting.
    if (firstRun) await Onboarding.preload().catch(() => {});
    mark("boot:mount");
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
    // P8: the code-split panels load once the list is on screen (rows or its empty state),
    // at once on the onboarding screen, or after 3 s at the latest.
    let started = false;
    const preload = () => {
      if (started) return;
      started = true;
      preloadAllAtIdle();
    };
    if (firstRun) preload();
    else void firstRows().then(preload);
    setTimeout(preload, 3000);
  });
