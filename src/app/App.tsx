import { lazyPreload } from "../lib/lazy";
import { Mark } from "./icons";
import { AppDataProvider, useAppData } from "./data";
import { useGlobalKeys } from "./keyboard";
import { Shell } from "./Shell";
import "./app.css";

/** P8: only a first run needs it (main.tsx loads it before mounting when there is no account). */
export const Onboarding = lazyPreload(() => import("../features/onboarding").then((m) => m.default));

function Gate() {
  const { accounts, reloadAccounts } = useAppData();
  if (accounts === null) {
    return (
      <div className="splash" data-tauri-drag-region>
        <Mark size={28} />
      </div>
    );
  }
  if (accounts.length === 0) {
    return (
      <>
        {/* Onboarding has no chrome of its own: give the window a drag strip. */}
        <div className="titlebar-drag" data-tauri-drag-region />
        <Onboarding onDone={() => void reloadAccounts()} />
      </>
    );
  }
  return <Shell />;
}

export function App() {
  useGlobalKeys();
  return (
    <AppDataProvider>
      <Gate />
    </AppDataProvider>
  );
}
