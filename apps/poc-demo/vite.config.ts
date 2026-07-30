import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  server: {
    fs: {
      // Allow serving the workspace-linked @blank-sheet/doc-core package,
      // which lives outside this app's root in the monorepo.
      allow: [fileURLToPath(new URL("../..", import.meta.url))],
    },
  },
});
