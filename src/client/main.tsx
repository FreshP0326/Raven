import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./components/settings.css";
import "./components/index-settings.css";
import "./fonts-core.css";

const loadExtendedFonts = () => {
  void import("./fonts-extended.css");
};
function scheduleFonts() {
  if (window.requestIdleCallback) window.requestIdleCallback(loadExtendedFonts, { timeout: 5000 });
  else window.setTimeout(loadExtendedFonts, 1500);
}
if (document.readyState === "complete") scheduleFonts();
else window.addEventListener("load", scheduleFonts, { once: true });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
