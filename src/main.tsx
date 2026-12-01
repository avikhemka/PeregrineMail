import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import { App } from "./app/App";
import { applyCachedTheme } from "./features/settings/theme";
import { loadSettings } from "./features/settings/store";

// SET-3: theme attribute before the first paint; then the real settings (theme, shortcut
// overrides) arrive from the backend and are applied.
applyCachedTheme();
void loadSettings();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
