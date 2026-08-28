import { defineConfig } from "vite";

// base "./" so the build works both standalone and embedded under /demo/ on
// the GitHub Pages portfolio site.
export default defineConfig({
  base: "./",
  build: { target: "es2022" },
});
