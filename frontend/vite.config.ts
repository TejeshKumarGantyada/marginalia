import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import vercel from "../vercel.json" with { type: "json" };

// `npm run preview:site` sends the same security headers as the live site, so a blocked address shows up here first
const siteHeaders = Object.fromEntries(vercel.headers[0].headers.map((h) => [h.key, h.value]));

// `--mode site` builds the server-less site (SITE.md): relative addresses, so it works at any web address
export default defineConfig(({ mode }) => ({
  base: mode === "site" ? "./" : "/",
  build: { outDir: mode === "site" ? "dist-site" : "dist" },
  plugins: [react()],
  preview: { headers: mode === "site" ? siteHeaders : {} },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8000" } },
}));
