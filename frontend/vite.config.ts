/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import houdini from "houdini/vite";

export default defineConfig({
  plugins: [houdini(), svelte(), tailwindcss()],
  resolve: {
    alias: {
      $shared: import.meta.dirname + "/../shared",
      $houdini: import.meta.dirname + "/$houdini",
    },
    // Use Svelte's browser entry under jsdom — without this, vitest pulls
    // the SSR build and component mount() throws "lifecycle_function_unavailable".
    conditions: ["browser"],
  },
  server: {
    proxy: {
      "/api": "http://localhost:4000",
      "/graphql": { target: "http://localhost:4000", ws: true },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./test-setup.ts"],
  },
});
