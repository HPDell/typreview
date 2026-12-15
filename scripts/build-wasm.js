const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const result = spawnSync("cargo", [
  "build",
  "--release",
  "--target",
  "wasm32-wasip1",
  "--manifest-path",
  "native/Cargo.toml",
], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status || 1);
}
const source = path.join(root, "native", "target", "wasm32-wasip1", "release", "typreview-engine.wasm");
const destination = path.join(root, "engine", "typreview-engine.wasm");
const temporary = `${destination}.${process.pid}.tmp`;
try {
  fs.copyFileSync(source, temporary);
  fs.renameSync(temporary, destination);
} finally {
  fs.rmSync(temporary, { force: true });
}
console.log(`typreview WASM engine: ${path.relative(root, destination)}`);
