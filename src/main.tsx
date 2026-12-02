// B4: the first import sends `bootstrap`; React mounts once its reply is in, with the first
// frame's data seeded, so launch paints real rows directly (no splash → skeleton → rows).
import "./lib/bootStart";
import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import { App, Onboarding } from "./app/App";
import { applyCachedTheme } from "./features/settings/theme";
import { loadSettings, seedSettings } from "./features/settings/store";
import { refreshSplits, seedSplits } from "./features/splits/useSplits";
import { bootReady, mark } from "./lib/boot";
import { installLaunchMark, whenRowsPainted } from "./lib/launchMark";
import { preloadAllAtIdle } from "./lib/lazy";
import { installLogForwarding } from "./lib/logForward";
import { installTimings } from "./lib/timings";

// SET-3: theme attribute before the first paint; then the real settings (theme, shortcut
// overrides) arrive with the boot reply and are applied before React mounts.
installLogForwarding();
applyCachedTheme();
installLaunchMark();

void bootReady().then(async (boot) => {
  if (boot?.settings) seedSettings(boot.settings);
  else void loadSettings();
  if (boot?.splits) {
    seedSplits(boot.splits);
    // Catch up on changes between the boot read and the split list's live listener.
    setTimeout(() => void refreshSplits(), 300);
  }
  if (boot?.debugTimings) installTimings();
  // First run: the onboarding chunk is the first screen, so load it before mounting.
  if (boot && boot.accounts.length === 0) await Onboarding.preload().catch(() => {});
  mark("boot:mount");
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
  // P8: the code-split panels load once the list is on screen (or soon, without a list).
  let started = false;
  const preload = () => {
    if (started) return;
    started = true;
    preloadAllAtIdle();
  };
  whenRowsPainted(preload);
  setTimeout(preload, 3000);
});
