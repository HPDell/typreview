import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface FontMapping {
  hostPath: string;
  guestPath: string;
}

export interface FontResources {
  mappings: FontMapping[];
  files: string[];
}

const fontExtensions = new Set([".ttf", ".ttc", ".otf", ".otc"]);
const cache = new Map<string, Promise<FontResources>>();

export async function findProjectRoot(fileName: string): Promise<string> {
  const fileDirectory = path.dirname(path.resolve(fileName));
  for (let directory = fileDirectory; ; directory = path.dirname(directory)) {
    const markers = await Promise.all(["typst.toml", ".git"].map(marker =>
      fs.promises.stat(path.join(directory, marker)).catch(() => undefined),
    ));
    if (markers[0]?.isFile() || markers[1]?.isDirectory() || markers[1]?.isFile()) {
      return directory;
    }
    if (path.dirname(directory) === directory) {
      return fileDirectory;
    }
  }
}

export function systemFontDirectories(): string[] {
  const home = os.homedir();
  switch (process.platform) {
    case "win32":
      return [
        path.join(process.env.WINDIR || "C:\\Windows", "Fonts"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Microsoft", "Windows", "Fonts"),
      ];
    case "darwin":
      return [
        "/System/Library/Fonts",
        "/System/Library/Fonts/Supplemental",
        "/Library/Fonts",
        path.join(home, "Library", "Fonts"),
      ];
    default: {
      const dataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
      return [
        path.join(dataHome, "fonts"),
        "/usr/local/share/fonts",
        "/usr/share/fonts",
      ];
    }
  }
}

export function typstPackageDirectory(): string {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "typst", "packages");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "typst", "packages");
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(dataHome, "typst", "packages");
}

export function typstPackageCacheDirectory(): string {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "typst", "packages");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Caches", "typst", "packages");
  }
  const cacheHome = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(cacheHome, "typst", "packages");
}

export function scanFontFiles(directories: string[]): Promise<FontResources> {
  const key = JSON.stringify(directories);
  let result = cache.get(key);
  if (!result) {
    result = scan(directories);
    cache.set(key, result);
  }
  return result;
}

async function scan(directories: string[]): Promise<FontResources> {
  const mappings: FontMapping[] = [];
  const files: string[] = [];
  const unique = [...new Set(directories.map(directory => path.resolve(directory)))];
  for (const directory of unique) {
    try {
      if (!(await fs.promises.stat(directory)).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const guestPath = `/fonts/${mappings.length}`;
    mappings.push({ hostPath: directory, guestPath });
    const visited = new Set<string>();
    await walk(directory, guestPath, visited, files);
  }
  return { mappings, files };
}

async function walk(hostPath: string, guestPath: string, visited: Set<string>, files: string[]): Promise<void> {
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(hostPath);
  } catch {
    return;
  }
  if (visited.has(realPath)) {
    return;
  }
  visited.add(realPath);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(hostPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const hostEntry = path.join(hostPath, entry.name);
    const guestEntry = `${guestPath}/${entry.name}`;
    if (entry.isDirectory()) {
      await walk(hostEntry, guestEntry, visited, files);
      continue;
    }
    let file = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.promises.stat(hostEntry);
        if (stat.isDirectory()) {
          await walk(hostEntry, guestEntry, visited, files);
          continue;
        }
        file = stat.isFile();
      } catch {
        continue;
      }
    }
    if (file && fontExtensions.has(path.extname(entry.name).toLowerCase())) {
      files.push(guestEntry);
    }
  }
}
