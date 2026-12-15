const fs = require("node:fs");
const { WASI } = require("node:wasi");

async function main() {
  const [wasmPath, projectRoot, packageRoot, fontMappingsJson] = process.argv.slice(2);
  const fontMappings = JSON.parse(fontMappingsJson || "[]");
  const preopens = { "/project": projectRoot };

  if (packageRoot && fs.existsSync(packageRoot)) {
    preopens["/packages"] = packageRoot;
  }
  for (const mapping of fontMappings) {
    preopens[mapping.guestPath] = mapping.hostPath;
  }

  const wasi = new WASI({
    version: "preview1",
    args: ["typreview-engine", "[]", "/packages"],
    env: {},
    preopens,
    stdin: 0,
    stdout: 1,
    stderr: 2,
  });
  const module = await WebAssembly.compile(fs.readFileSync(wasmPath));
  const instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasi.wasiImport,
  });
  wasi.start(instance);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
