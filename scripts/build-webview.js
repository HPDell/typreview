const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const outputDirectory = path.join(root, "dist", "webview");
fs.rmSync(outputDirectory, { recursive: true, force: true });

esbuild.build({
  entryPoints: [path.join(root, "webview", "preview.js")],
  outfile: path.join(outputDirectory, "preview.js"),
  bundle: true,
  format: "iife",
  target: "es2022",
  sourcemap: true,
}).catch(() => {
  process.exit(1);
});
