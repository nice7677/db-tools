import React from "react";
import ReactDOM from "react-dom/client";
import "./theme/tokens.css";
import "./theme/base.css";
import "./monacoSetup";
import "./theme/theme";
import "./features/register";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
