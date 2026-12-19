import React from "react";
import ReactDOM from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles/theme.css";
import "./styles/app.css";
import "./styles/inspector.css";
import "./styles/views.css";
import "./styles/navigation.css";
import "./styles/entries.css";
import "./styles/settings.css";
import "./styles/agent-watch.css";
import "./styles/review.css";
import "./styles/rules.css";
import "./styles/agents.css";
import "./styles/learn.css";
import "./styles/harness.css";
import App from "./App";

/**
 * Dev-only convenience: `npm run dev` → http://localhost:1420/?mock=1 (or ?mock=noagents)
 * installs an in-browser fake of the Tauri backend so the UI can be exercised without Rust.
 * Never included in production builds.
 */
async function prepareDevMock(): Promise<void> {
  if (!import.meta.env.DEV) return;
  const mode = new URLSearchParams(window.location.search).get("mock");
  if (!mode) return;
  const { installMockBackend } = await import("./dev/mockBackend");
  installMockBackend();
}

function renderApp(): void {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void prepareDevMock()
  .catch((err) => {
    console.warn("[wecode] dev mock backend failed to install", err);
  })
  .finally(renderApp);
