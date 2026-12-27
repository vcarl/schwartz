import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// The coordinator serves dist/ at its root (SPEC §9.1); the strict CSP allows no inline code,
// so the build emits one script and one stylesheet and nothing inline.
export default defineConfig({
  plugins: [react()],
  build: { target: "es2024", assetsInlineLimit: 0 },
  server: { proxy: { "/v1": "http://127.0.0.1:8788" } },
})
