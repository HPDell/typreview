const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const executable = process.platform === "win32" ? "typreview-engine.exe" : "typreview-engine";
const result = spawnSync("cargo", ["build", "--release", "--manifest-path", "native/Cargo.toml"], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status || 1);
}
const source = path.join(root, "native", "target", "release", executable);
const destinationDirectory = path.join(root, "native", "bin", `${process.platform}-${process.arch}`);
fs.mkdirSync(destinationDirectory, { recursive: true });
const destination = path.join(destinationDirectory, executable);
const temporary = `${destination}.${process.pid}.tmp`;
try {
  fs.copyFileSync(source, temporary);
  fs.chmodSync(temporary, 0o755);
  fs.renameSync(temporary, destination);
} finally {
  fs.rmSync(temporary, { force: true });
}
console.log(`typreview engine: ${path.relative(root, destination)}`);
