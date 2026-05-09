import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// WebGPU + WGSL + top-level await all need esnext target.
// /api/* and /ws are proxied to the local MCP server on :5417 so the SPA
// uses same-origin URLs in dev. In prod, Cloudflare Pages routes /api to
// the user's local MCP server (or a deployed Worker) — same path shape,
// no code change in the SPA.
export default defineConfig({
  plugins: [solid()],
  // .wgsl shader source treated as string asset; .json handled by Vite natively
  assetsInclude: ["**/*.wgsl"],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://localhost:5417",
        changeOrigin: true,
        // SSE: keep connection open, don't buffer
        configure: (proxy) => {
          // Browsers omit `Origin` on same-origin GET/HEAD requests, but the
          // local MCP enforces a same-origin allowlist that requires the
          // header to be present and equal to the SPA's origin. Inject it on
          // every proxied request so the dev SPA's same-origin fetches don't
          // hit 403. Production goes through Cloudflare which sends Origin
          // naturally, so this is a dev-only concern.
          proxy.on("proxyReq", (proxyReq) => {
            if (!proxyReq.getHeader("Origin")) {
              proxyReq.setHeader("Origin", "http://localhost:5173");
            }
          });
          proxy.on("proxyRes", (proxyRes) => {
            proxyRes.headers["cache-control"] = "no-cache";
          });
        },
      },
      "/ws": {
        target: "ws://localhost:5417",
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    target: "esnext",
    sourcemap: true,
  },
  esbuild: {
    target: "esnext",
  },
  optimizeDeps: {
    esbuildOptions: { target: "esnext" },
  },
});
