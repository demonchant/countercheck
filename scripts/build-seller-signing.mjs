import { build } from "esbuild";

await build({
  entryPoints: ["src/seller-signing-browser.mjs"],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  outfile: "public/seller-signing.bundle.js",
  logLevel: "info",
});
