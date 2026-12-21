import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyThemeToDocument, loadSavedTheme } from "./lib/theme";
import "./index.css";

// 首帧渲染前同步应用已保存主题，避免深浅色闪烁
applyThemeToDocument(loadSavedTheme());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
