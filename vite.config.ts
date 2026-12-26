import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  root: "src/client",
  resolve: {
    alias: [{ find: /^three$/, replacement: "three/src/Three.js" }],
  },
  build: {
    outDir: "../../dist-client",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "^/(api|media)(/|\\?|$)": {
        target: process.env.RAVEN_DEV_PROXY ?? process.env.EAGLE_DEV_PROXY ?? "http://127.0.0.1:4177",
        // Preserve the browser's Host for the server's same-origin check.
        changeOrigin: false,
      },
    },
  },
});
