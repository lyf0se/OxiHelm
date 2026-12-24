import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyThemeToDocument, loadSavedAccent, loadSavedTheme } from "./lib/theme";
import "./index.css";

// 首帧渲染前同步应用已保存主题与强调色，避免启动瞬间颜色跳变闪烁
applyThemeToDocument(loadSavedTheme(), loadSavedAccent());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
