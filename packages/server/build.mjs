import { build } from "esbuild";

// Bundle each entry point into one self-contained ESM file, so the native host
// manifest and the agent config point at a single script with no workspace
// resolution at runtime.
await build({
  entryPoints: { "tabpilot-host": "src/host-main.ts", "tabpilot-mcp": "src/mcp-main.ts", "tabpilot-install": "src/install-main.ts" },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Some bundled CommonJS dependencies call require() for Node built-ins.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  logLevel: "info",
});
