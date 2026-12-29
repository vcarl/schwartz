import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

// Placeholders until the site has an address and a newsletter; `pnpm check:launch` refuses them.
process.env["VITE_ORIGIN"] ??= "https://schwartz.example"
process.env["VITE_SIGNUP_URL"] ??= "https://newsletter.example/schwartz"

const page = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  appType: "mpa",
  build: {
    target: "es2024",
    rollupOptions: {
      input: [page("index.html"), page("vision/index.html"), page("contribute/index.html")],
    },
  },
})
