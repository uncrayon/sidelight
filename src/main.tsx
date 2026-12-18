import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/ubuntu-sans/400.css";
import "@fontsource/ubuntu-sans/400-italic.css";
import "@fontsource/ubuntu-sans/700.css";
import "@fontsource/ubuntu-sans/800.css";
import "@fontsource/ubuntu-sans-mono/400.css";
import "pdfjs-dist/web/pdf_viewer.css";
import "./styles/tokens.css";
import "./styles/components.css";
import "./styles/app.css";
import App from "./App";
import { restorePaneWidths } from "./components/PaneResizer";

restorePaneWidths();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
