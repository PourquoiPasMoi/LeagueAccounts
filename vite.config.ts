import { defineConfig } from "vite";

// League cursors (ui/src/cursor.css): the app's own `cursor: pointer` and `cursor: default` become variables with the
// same value as fallback, so a chosen pointer set replaces them everywhere and without one nothing changes.
const cursorVariables = {
  postcssPlugin: "cursor-variables",
  Declaration: {
    cursor(declaration: { value: string }) {
      if (declaration.value === "pointer" || declaration.value === "default") declaration.value = `var(--cursor-${declaration.value}, ${declaration.value})`;
    },
  },
};

// Tauri expects a fixed dev port and serves the built files from ../dist.
export default defineConfig({
  root: "ui",
  clearScreen: false,
  css: { postcss: { plugins: [cursorVariables] } },
  server: { port: 1420, strictPort: true },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        // Relative to the project folder, where every npm script runs.
        main: "ui/index.html",
        tray: "ui/tray.html",
        overlay: "ui/overlay.html",
        gameoverlay: "ui/game-overlay.html",
        gameoverlayplace: "ui/game-overlay-place.html",
      },
    },
  },
});
