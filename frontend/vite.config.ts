import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api/events/stream": {
        target: "http://localhost:4000",
        changeOrigin: true,
        timeout: 0,
        proxyTimeout: 0,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            req.on("close", () => {
              if (!proxyReq.destroyed) {
                proxyReq.destroy();
              }
            });
          });
          proxy.on("error", (err, _req, res) => {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === "ECONNRESET" || code === "EPIPE") {
              if ("writableEnded" in res && !res.writableEnded) {
                res.end();
              }
              return;
            }
            console.error("[vite sse proxy error]", err.message);
          });
        },
      },
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
      },
    },
  },
});
