import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const PACKAGE_ROOT = dirname(Bun.fileURLToPath(import.meta.url));
export const DEFAULT_DIST_DIR = join(PACKAGE_ROOT, "dist");

export interface BuildExtensionResult {
  outDir: string;
  files: string[];
  bookmarkletBytes: number;
}

async function bundleEntry(options: {
  entrypoint: string;
  outDir: string;
  format: "esm" | "iife";
  minify?: boolean;
}): Promise<string> {
  const result = await Bun.build({
    entrypoints: [options.entrypoint],
    outdir: options.outDir,
    target: "browser",
    format: options.format,
    minify: options.minify ?? false,
    sourcemap: "none",
  });

  if (!result.success) {
    const messages = result.logs.map((log) => log.message).join("\n");
    throw new Error(`Bun.build failed for ${options.entrypoint}:\n${messages}`);
  }

  const output = result.outputs[0];
  if (!output) {
    throw new Error(`Bun.build produced no output for ${options.entrypoint}`);
  }
  return output.path;
}

/**
 * Bundles the Manifest V3 Chrome extension (`background.js`, `content.js`, `popup.js`)
 * and standalone bookmarklet (`bookmarklet.js` + `bookmarklet.url.txt`) into `outDir`.
 */
export async function buildExtension(
  outDir: string = DEFAULT_DIST_DIR,
): Promise<BuildExtensionResult> {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const backgroundPath = await bundleEntry({
    entrypoint: join(PACKAGE_ROOT, "src/background.ts"),
    outDir,
    format: "esm",
  });

  const contentPath = await bundleEntry({
    entrypoint: join(PACKAGE_ROOT, "src/content.ts"),
    outDir,
    format: "iife",
  });

  const popupPath = await bundleEntry({
    entrypoint: join(PACKAGE_ROOT, "src/popup.ts"),
    outDir,
    format: "iife",
  });

  const bookmarkletPath = await bundleEntry({
    entrypoint: join(PACKAGE_ROOT, "src/bookmarklet.ts"),
    outDir,
    format: "iife",
    minify: true,
  });

  const minifiedBookmarklet = (await Bun.file(bookmarkletPath).text()).trim();
  const bookmarkletUrlPath = join(outDir, "bookmarklet.url.txt");
  await Bun.write(
    bookmarkletUrlPath,
    `javascript:${encodeURIComponent(minifiedBookmarklet)}\n`,
  );

  const staticFiles = ["manifest.json", "popup.html", "popup.css"] as const;
  const copiedPaths: string[] = [];
  for (const filename of staticFiles) {
    const dest = join(outDir, filename);
    await copyFile(join(PACKAGE_ROOT, filename), dest);
    copiedPaths.push(dest);
  }

  return {
    outDir,
    files: [
      backgroundPath,
      contentPath,
      popupPath,
      bookmarkletPath,
      bookmarkletUrlPath,
      ...copiedPaths,
    ],
    bookmarkletBytes: minifiedBookmarklet.length,
  };
}

if (import.meta.main) {
  const result = await buildExtension();
  console.log(
    `Built @sf6-stats/extension into ${result.outDir} (${result.files.length} files, bookmarklet ${result.bookmarkletBytes} bytes)`,
  );
}
