import { copyFile, mkdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_EXPORT_DIR = resolve(THIS_DIR, "../../data/export");

const EXPORT_FILES = [
  { name: "matches.parquet", contentType: "application/octet-stream" },
  { name: "summary.json", contentType: "application/json; charset=utf-8" },
] as const;

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * Serves `data/export/{matches.parquet,summary.json}` at `/data/*` during `vite dev`
 * and copies any present export artifacts into `dist/data/` during `vite build`.
 */
function sf6ExportDataPlugin(): Plugin {
  let outDir = resolve(THIS_DIR, "dist");

  return {
    name: "sf6-export-data",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || (req.method !== "GET" && req.method !== "HEAD")) {
          next();
          return;
        }
        const pathname = req.url.split("?")[0] ?? "";
        const match = EXPORT_FILES.find((entry) => pathname.endsWith(`/data/${entry.name}`));
        if (!match) {
          next();
          return;
        }

        const sourcePath = resolve(REPO_EXPORT_DIR, match.name);
        if (!(await fileExists(sourcePath))) {
          res.statusCode = 404;
          res.end(`Missing export artifact: data/export/${match.name}`);
          return;
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", match.contentType);
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sourcePath).pipe(res);
      });
    },
    async closeBundle() {
      const targetDir = resolve(outDir, "data");
      let createdDir = false;
      for (const entry of EXPORT_FILES) {
        const src = resolve(REPO_EXPORT_DIR, entry.name);
        if (!(await fileExists(src))) {
          continue;
        }
        if (!createdDir) {
          await mkdir(targetDir, { recursive: true });
          createdDir = true;
        }
        await copyFile(src, resolve(targetDir, entry.name));
      }
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? "./",
  plugins: [react(), sf6ExportDataPlugin()],
  build: {
    target: "esnext",
    outDir: "dist",
  },
  worker: {
    format: "es",
  },
  optimizeDeps: {
    exclude: ["@duckdb/duckdb-wasm"],
  },
});
