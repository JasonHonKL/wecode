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
import "./styles/chrome.css";
import "./styles/review.css";
import "./styles/rules.css";
import "./styles/agents.css";
import "./styles/learn.css";
import "./styles/tactical.css";
import "./styles/harness.css";
import "./styles/error-boundary.css";
import "./styles/agentPicker.css";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary label="WeCode">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
