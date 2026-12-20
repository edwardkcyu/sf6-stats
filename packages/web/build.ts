import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const PACKAGE_ROOT = dirname(Bun.fileURLToPath(import.meta.url));
export const DEFAULT_DIST_DIR = join(PACKAGE_ROOT, "dist");

export interface BuildWebOptions {
  outDir?: string;
  basePath?: string;
  apiBaseUrl?: string;
  extensionId?: string;
}

export interface BuildWebResult {
  outDir: string;
  files: string[];
}

/** Bundles `packages/web/index.html` into static assets using Bun's native HTML bundler. */
export async function buildWebApp(options: BuildWebOptions = {}): Promise<BuildWebResult> {
  const outDir = options.outDir ?? DEFAULT_DIST_DIR;
  const basePath = options.basePath ?? process.env.VITE_BASE_PATH ?? "/";
  const apiBaseUrl = options.apiBaseUrl ?? process.env.VITE_API_BASE_URL ?? "";
  const extensionId = options.extensionId ?? process.env.VITE_EXTENSION_ID ?? "";

  await rm(outDir, { recursive: true, force: true });

  const result = await Bun.build({
    entrypoints: [join(PACKAGE_ROOT, "index.html")],
    outdir: outDir,
    target: "browser",
    minify: true,
    sourcemap: "none",
    publicPath: basePath,
    define: {
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiBaseUrl),
      "import.meta.env.VITE_EXTENSION_ID": JSON.stringify(extensionId),
    },
  });

  if (!result.success) {
    const messages = result.logs.map((log) => log.message).join("\n");
    throw new Error(`Bun.build failed for packages/web:\n${messages}`);
  }

  return {
    outDir,
    files: result.outputs.map((output) => output.path),
  };
}

if (import.meta.main) {
  const built = await buildWebApp();
  console.log(`Built ${built.files.length} web assets in ${built.outDir}`);
}
