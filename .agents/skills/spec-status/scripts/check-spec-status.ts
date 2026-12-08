import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const DOC_STATUSES = [
  "📝 Draft",
  "⬜ Not Started",
  "🚧 In Progress",
  "👀 In Review",
  "✅ Done",
  "⏸️ Blocked",
  "🗄️ Superseded",
] as const;

export const ROW_STATUSES = [
  "⬜ Not Started",
  "🚧 In Progress",
  "👀 In Review",
  "✅ Done",
  "⏸️ Blocked",
] as const;

export type DocStatus = (typeof DOC_STATUSES)[number];
export type RowStatus = (typeof ROW_STATUSES)[number];

export interface TrackerRow {
  pr: string;
  scope: string;
  title: string;
  status: RowStatus | string;
  branchOrPr: string;
  notes: string;
}

export interface SpecCheckResult {
  file: string;
  relativePath: string;
  docStatus: DocStatus | null;
  reportedDone: number | null;
  reportedTotal: number | null;
  lastUpdated: string | null;
  actualDone: number;
  actualTotal: number;
  rows: TrackerRow[];
  errors: string[];
}

export interface RegistryRow {
  file: string;
  scope: string;
  status: string;
  progress: string;
  lastUpdated: string;
}

export interface RegistryCheckResult {
  reportedDoneSpecs: number | null;
  reportedActiveSpecs: number | null;
  reportedDonePrs: number | null;
  reportedTotalPrs: number | null;
  lastUpdated: string | null;
  computedDoneSpecs: number;
  computedActiveSpecs: number;
  computedDonePrs: number;
  computedTotalPrs: number;
  rows: RegistryRow[];
  errors: string[];
}

export interface SpecCheckReport {
  ok: boolean;
  rootDir: string;
  specs: SpecCheckResult[];
  registry: RegistryCheckResult;
  errors: string[];
}

export interface CheckSpecsOptions {
  rootDir?: string;
}

function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, "\n").split("\n");
}

function parseTableCells(line: string): string[] {
  const trimmed = line.trim();
  const withoutLeading = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const withoutTrailing = withoutLeading.endsWith("|")
    ? withoutLeading.slice(0, -1)
    : withoutLeading;
  return withoutTrailing.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function extractTableLines(sectionLines: readonly string[]): string[] {
  const withoutComments = sectionLines.join("\n").replace(/<!--[\s\S]*?-->/g, "");
  return withoutComments.split("\n").filter((line) => line.trim().startsWith("|"));
}

function parseDocStatus(rawValue: string): DocStatus | null {
  const value = rawValue.trim();
  for (const badge of DOC_STATUSES) {
    if (value === badge) {
      return badge;
    }
    if (value.startsWith(badge)) {
      const rest = value.slice(badge.length);
      if (/^\s+(?:\(|·)/.test(rest)) {
        return badge;
      }
    }
  }
  return null;
}

function isRowStatus(value: string): value is RowStatus {
  return (ROW_STATUSES as readonly string[]).includes(value);
}

function validateSpecFile(specDir: string, fileName: string): SpecCheckResult {
  const filePath = join(specDir, fileName);
  const relativePath = `spec/${fileName}`;
  const errors: string[] = [];
  const rows: TrackerRow[] = [];

  if (!existsSync(filePath)) {
    return {
      file: fileName,
      relativePath,
      docStatus: null,
      reportedDone: null,
      reportedTotal: null,
      lastUpdated: null,
      actualDone: 0,
      actualTotal: 0,
      rows,
      errors: [`${relativePath}: File does not exist.`],
    };
  }

  const lines = splitLines(readFileSync(filePath, "utf8"));

  // 1. Validate "> **Spec Status**: ..."
  const statusMatches = lines.filter((line) => /^>\s*\*\*Spec Status\*\*:/.test(line.trim()));
  let docStatus: DocStatus | null = null;
  if (statusMatches.length !== 1) {
    errors.push(
      `${relativePath}: Expected exactly 1 '> **Spec Status**: ...' line, found ${statusMatches.length}.`,
    );
  } else {
    const rawLine = statusMatches[0] ?? "";
    const value = rawLine.replace(/^>\s*\*\*Spec Status\*\*:\s*/, "").trim();
    docStatus = parseDocStatus(value);
    if (!docStatus) {
      errors.push(
        `${relativePath}: Invalid Spec Status '${value}'. Must start with one of: ${DOC_STATUSES.join(", ")}.`,
      );
    }
  }

  // 2. Validate "> **Spec Progress**: <done> / <total> PRs merged... · Last updated: YYYY-MM-DD"
  const progressMatches = lines.filter((line) => /^>\s*\*\*Spec Progress\*\*:/.test(line.trim()));
  let reportedDone: number | null = null;
  let reportedTotal: number | null = null;
  let lastUpdated: string | null = null;

  if (progressMatches.length !== 1) {
    errors.push(
      `${relativePath}: Expected exactly 1 '> **Spec Progress**: ...' line, found ${progressMatches.length}.`,
    );
  } else {
    const rawLine = progressMatches[0] ?? "";
    const match = rawLine
      .trim()
      .match(
        /^>\s*\*\*Spec Progress\*\*:\s*(\d+)\s*\/\s*(\d+)\s*PRs merged(?:\s*\(.+\))?\s*·\s*Last updated:\s*(\d{4}-\d{2}-\d{2})\s*$/,
      );
    if (!match) {
      errors.push(
        `${relativePath}: Invalid Spec Progress format '${rawLine.trim()}'. Expected '> **Spec Progress**: <done> / <total> PRs merged (...) · Last updated: YYYY-MM-DD'.`,
      );
    } else {
      reportedDone = Number(match[1]);
      reportedTotal = Number(match[2]);
      lastUpdated = match[3] ?? null;
    }
  }

  // 3. Validate "### Implementation Progress Tracker"
  const trackerIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "### Implementation Progress Tracker") {
      trackerIndices.push(i);
    }
  }

  if (trackerIndices.length !== 1) {
    errors.push(
      `${relativePath}: Expected exactly 1 '### Implementation Progress Tracker' heading, found ${trackerIndices.length}.`,
    );
  } else {
    const startIdx = (trackerIndices[0] ?? 0) + 1;
    let endIdx = lines.length;
    for (let i = startIdx; i < lines.length; i++) {
      if (/^#{1,3}\s+/.test((lines[i] ?? "").trim())) {
        endIdx = i;
        break;
      }
    }

    const sectionLines = lines.slice(startIdx, endIdx);
    const tableLines = extractTableLines(sectionLines);

    if (tableLines.length < 2) {
      errors.push(
        `${relativePath}: '### Implementation Progress Tracker' must contain a Markdown table with header and separator rows.`,
      );
    } else {
      const headerCells = parseTableCells(tableLines[0] ?? "");
      if (headerCells.length < 6) {
        errors.push(
          `${relativePath}: Tracker table header must have at least 6 columns, found ${headerCells.length}.`,
        );
      }

      const sepCells = parseTableCells(tableLines[1] ?? "");
      if (!isSeparatorRow(sepCells)) {
        errors.push(`${relativePath}: Tracker table is missing a valid Markdown separator row.`);
      }

      for (let r = 2; r < tableLines.length; r++) {
        const line = tableLines[r] ?? "";
        const cells = parseTableCells(line);
        if (cells.length < 6) {
          errors.push(
            `${relativePath}: Tracker row '${line.trim()}' has ${cells.length} columns; expected at least 6.`,
          );
          continue;
        }

        const pr = cells[0] ?? "";
        const scope = cells[1] ?? "";
        const title = cells[2] ?? "";
        const status = cells[3] ?? "";
        const branchOrPr = cells[4] ?? "";
        const notes = cells[5] ?? "";

        if (!/^PR\s+(?:#\d+|[A-Za-z0-9_-]+)$/.test(pr)) {
          errors.push(
            `${relativePath}: Invalid PR identifier '${pr}'. Expected 'PR #<n>' or 'PR <id>'.`,
          );
        }

        if (!isRowStatus(status)) {
          errors.push(
            `${relativePath}: Invalid row status '${status}' for ${pr}. Must be one of: ${ROW_STATUSES.join(", ")}.`,
          );
        } else if (status === "✅ Done" && !/#\d+/.test(branchOrPr)) {
          errors.push(
            `${relativePath}: Row ${pr} is marked '✅ Done' but Branch / PR '${branchOrPr}' is missing a '#<number>' PR reference.`,
          );
        }

        rows.push({ pr, scope, title, status, branchOrPr, notes });
      }
    }
  }

  const actualTotal = rows.length;
  const actualDone = rows.filter((row) => row.status === "✅ Done").length;
  const inProgressCount = rows.filter((row) => row.status === "🚧 In Progress").length;
  const inReviewCount = rows.filter((row) => row.status === "👀 In Review").length;
  const notStartedCount = rows.filter((row) => row.status === "⬜ Not Started").length;

  // 4. Progress count consistency
  if (reportedDone !== null && reportedTotal !== null) {
    if (reportedDone !== actualDone || reportedTotal !== actualTotal) {
      errors.push(
        `${relativePath}: Spec Progress mismatch: reported ${reportedDone} / ${reportedTotal} PRs merged, but tracker table has ${actualDone} ✅ Done out of ${actualTotal} rows.`,
      );
    }
  }

  // 5. Document status vs row status consistency
  if (docStatus !== null) {
    if (actualTotal === 0) {
      if (docStatus !== "📝 Draft" && docStatus !== "🗄️ Superseded") {
        errors.push(
          `${relativePath}: Spec has 0 tracker rows, so Spec Status must be '📝 Draft' or '🗄️ Superseded' (got '${docStatus}').`,
        );
      }
    } else {
      if (docStatus === "✅ Done" && actualDone !== actualTotal) {
        errors.push(
          `${relativePath}: Spec Status is '✅ Done' but only ${actualDone} / ${actualTotal} tracker rows are '✅ Done'.`,
        );
      }
      if (docStatus === "⬜ Not Started" && (actualDone > 0 || inProgressCount > 0 || inReviewCount > 0)) {
        errors.push(
          `${relativePath}: Spec Status is '⬜ Not Started' but tracker contains active or completed PR rows.`,
        );
      }
      if (actualDone === actualTotal && docStatus !== "✅ Done" && docStatus !== "🗄️ Superseded") {
        errors.push(
          `${relativePath}: All ${actualTotal} PR rows are '✅ Done', so Spec Status must be '✅ Done' or '🗄️ Superseded' (got '${docStatus}').`,
        );
      }
      if (docStatus === "👀 In Review" && (inReviewCount === 0 || notStartedCount > 0 || inProgressCount > 0)) {
        errors.push(
          `${relativePath}: Spec Status is '👀 In Review' which requires at least 1 '👀 In Review' row and zero '⬜ Not Started' / '🚧 In Progress' rows.`,
        );
      }
    }
  }

  return {
    file: fileName,
    relativePath,
    docStatus,
    reportedDone,
    reportedTotal,
    lastUpdated,
    actualDone,
    actualTotal,
    rows,
    errors,
  };
}

function validateRegistryFile(
  specDir: string,
  discoveredFiles: readonly string[],
  specResults: readonly SpecCheckResult[],
): RegistryCheckResult {
  const readmePath = join(specDir, "README.md");
  const errors: string[] = [];
  const rows: RegistryRow[] = [];

  const activeSpecs = specResults.filter((s) => s.docStatus !== "🗄️ Superseded");
  const computedActiveSpecs = activeSpecs.length;
  const computedDoneSpecs = activeSpecs.filter((s) => s.docStatus === "✅ Done").length;
  const computedDonePrs = activeSpecs.reduce((sum, s) => sum + s.actualDone, 0);
  const computedTotalPrs = activeSpecs.reduce((sum, s) => sum + s.actualTotal, 0);

  let reportedDoneSpecs: number | null = null;
  let reportedActiveSpecs: number | null = null;
  let reportedDonePrs: number | null = null;
  let reportedTotalPrs: number | null = null;
  let lastUpdated: string | null = null;

  if (!existsSync(readmePath)) {
    errors.push("spec/README.md: Registry file does not exist.");
    return {
      reportedDoneSpecs,
      reportedActiveSpecs,
      reportedDonePrs,
      reportedTotalPrs,
      lastUpdated,
      computedDoneSpecs,
      computedActiveSpecs,
      computedDonePrs,
      computedTotalPrs,
      rows,
      errors,
    };
  }

  const lines = splitLines(readFileSync(readmePath, "utf8"));

  // 1. Validate "> **Spec Registry**: ..."
  const registryBannerMatches = lines.filter((line) => /^>\s*\*\*Spec Registry\*\*:/.test(line.trim()));
  if (registryBannerMatches.length !== 1) {
    errors.push(
      `spec/README.md: Expected exactly 1 '> **Spec Registry**: ...' line, found ${registryBannerMatches.length}.`,
    );
  } else {
    const rawLine = registryBannerMatches[0] ?? "";
    const match = rawLine
      .trim()
      .match(
        /^>\s*\*\*Spec Registry\*\*:\s*(\d+)\s*\/\s*(\d+)\s*active specs done\s*\((\d+)\s*\/\s*(\d+)\s*tracked PRs merged\)\s*·\s*Last updated:\s*(\d{4}-\d{2}-\d{2})\s*$/,
      );
    if (!match) {
      errors.push(
        `spec/README.md: Invalid Spec Registry banner '${rawLine.trim()}'. Expected '> **Spec Registry**: <done> / <active> active specs done (<donePrs> / <totalPrs> tracked PRs merged) · Last updated: YYYY-MM-DD'.`,
      );
    } else {
      reportedDoneSpecs = Number(match[1]);
      reportedActiveSpecs = Number(match[2]);
      reportedDonePrs = Number(match[3]);
      reportedTotalPrs = Number(match[4]);
      lastUpdated = match[5] ?? null;

      if (
        reportedDoneSpecs !== computedDoneSpecs ||
        reportedActiveSpecs !== computedActiveSpecs ||
        reportedDonePrs !== computedDonePrs ||
        reportedTotalPrs !== computedTotalPrs
      ) {
        errors.push(
          `spec/README.md: Spec Registry banner mismatch: reported ${reportedDoneSpecs} / ${reportedActiveSpecs} active specs (${reportedDonePrs} / ${reportedTotalPrs} PRs), computed ${computedDoneSpecs} / ${computedActiveSpecs} active specs (${computedDonePrs} / ${computedTotalPrs} PRs).`,
        );
      }
    }
  }

  // 2. Validate "## Spec Registry" or "### Spec Registry" table
  const headingIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{2,3}\s+Spec Registry$/.test((lines[i] ?? "").trim())) {
      headingIndices.push(i);
    }
  }

  if (headingIndices.length !== 1) {
    errors.push(
      `spec/README.md: Expected exactly 1 '## Spec Registry' (or '### Spec Registry') heading, found ${headingIndices.length}.`,
    );
  } else {
    const startIdx = (headingIndices[0] ?? 0) + 1;
    let endIdx = lines.length;
    for (let i = startIdx; i < lines.length; i++) {
      if (/^#{1,3}\s+/.test((lines[i] ?? "").trim())) {
        endIdx = i;
        break;
      }
    }

    const tableLines = extractTableLines(lines.slice(startIdx, endIdx));
    if (tableLines.length < 2) {
      errors.push("spec/README.md: Spec Registry section must contain a Markdown table.");
    } else {
      const headerCells = parseTableCells(tableLines[0] ?? "");
      if (headerCells.length < 6) {
        errors.push(
          `spec/README.md: Spec Registry table header must have at least 6 columns, found ${headerCells.length}.`,
        );
      }

      const sepCells = parseTableCells(tableLines[1] ?? "");
      if (!isSeparatorRow(sepCells)) {
        errors.push("spec/README.md: Spec Registry table is missing a valid Markdown separator row.");
      }

      const seenFiles = new Set<string>();
      const specByFile = new Map(specResults.map((s) => [s.file, s]));

      for (let r = 2; r < tableLines.length; r++) {
        const line = tableLines[r] ?? "";
        const cells = parseTableCells(line);
        if (cells.length < 6) {
          errors.push(
            `spec/README.md: Registry row '${line.trim()}' has ${cells.length} columns; expected at least 6.`,
          );
          continue;
        }

        const specCol = cells[0] ?? "";
        const scope = cells[1] ?? "";
        const status = cells[2] ?? "";
        const progress = cells[3] ?? "";
        const rowUpdated = cells[4] ?? "";

        const linkMatch = specCol.match(/\(\.\/([^/)]+\.md)\)/);
        if (!linkMatch || !linkMatch[1]) {
          errors.push(
            `spec/README.md: Spec column '${specCol}' must contain a relative link like '(./FILENAME.md)'.`,
          );
          continue;
        }

        const file = linkMatch[1];
        if (seenFiles.has(file)) {
          errors.push(`spec/README.md: Duplicate registry entry for '${file}'.`);
          continue;
        }
        seenFiles.add(file);

        rows.push({ file, scope, status, progress, lastUpdated: rowUpdated });

        const targetSpec = specByFile.get(file);
        if (!targetSpec) {
          errors.push(`spec/README.md: Registry references nonexistent spec file 'spec/${file}'.`);
          continue;
        }

        if (targetSpec.docStatus !== null && status !== targetSpec.docStatus) {
          errors.push(
            `spec/README.md: Registry status for '${file}' is '${status}', but 'spec/${file}' reports '${targetSpec.docStatus}'.`,
          );
        }

        const expectedProgress = `${targetSpec.actualDone} / ${targetSpec.actualTotal} PRs`;
        if (progress !== expectedProgress) {
          errors.push(
            `spec/README.md: Registry progress for '${file}' is '${progress}', expected '${expectedProgress}'.`,
          );
        }

        if (targetSpec.lastUpdated !== null && rowUpdated !== targetSpec.lastUpdated) {
          errors.push(
            `spec/README.md: Registry Last Updated for '${file}' is '${rowUpdated}', but 'spec/${file}' reports '${targetSpec.lastUpdated}'.`,
          );
        }
      }

      for (const file of discoveredFiles) {
        if (!seenFiles.has(file)) {
          errors.push(`spec/README.md: Missing registry entry for 'spec/${file}'.`);
        }
      }
    }
  }

  return {
    reportedDoneSpecs,
    reportedActiveSpecs,
    reportedDonePrs,
    reportedTotalPrs,
    lastUpdated,
    computedDoneSpecs,
    computedActiveSpecs,
    computedDonePrs,
    computedTotalPrs,
    rows,
    errors,
  };
}

export function checkSpecs(options: CheckSpecsOptions = {}): SpecCheckReport {
  const rootDir = resolve(options.rootDir ?? resolveRepoRoot());
  const specDir = join(rootDir, "spec");
  const errors: string[] = [];

  if (!existsSync(specDir)) {
    const missingErr = `spec directory not found at ${specDir}`;
    return {
      ok: false,
      rootDir,
      specs: [],
      registry: {
        reportedDoneSpecs: null,
        reportedActiveSpecs: null,
        reportedDonePrs: null,
        reportedTotalPrs: null,
        lastUpdated: null,
        computedDoneSpecs: 0,
        computedActiveSpecs: 0,
        computedDonePrs: 0,
        computedTotalPrs: 0,
        rows: [],
        errors: [missingErr],
      },
      errors: [missingErr],
    };
  }

  const discoveredFiles = readdirSync(specDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md")
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === "PLAN.md") return -1;
      if (b === "PLAN.md") return 1;
      return a.localeCompare(b);
    });

  if (discoveredFiles.length === 0) {
    errors.push("spec/: No specification Markdown files found (excluding README.md).");
  }

  const specs = discoveredFiles.map((fileName) => validateSpecFile(specDir, fileName));
  for (const spec of specs) {
    errors.push(...spec.errors);
  }

  const registry = validateRegistryFile(specDir, discoveredFiles, specs);
  errors.push(...registry.errors);

  return {
    ok: errors.length === 0,
    rootDir,
    specs,
    registry,
    errors,
  };
}

function resolveRepoRoot(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode === 0) {
    const out = proc.stdout.toString().trim();
    if (out.length > 0) {
      return out;
    }
  }
  return process.cwd();
}

function printUsage(): void {
  console.log(`Usage: check-spec-status.sh [options]

Options:
  --root <dir>     Override repository root (default: git top-level or cwd)
  --spec <name>    Filter detailed tracker output to a matching spec (e.g. PLAN.md)
  --json           Emit structured JSON output
  --ci             Omit git worktree and recent commits footer
  --github         Fetch live PR states from GitHub (edwardkcyu/sf6-stats)
  -h, --help       Show this help message`);
}

function runGitOutput(rootDir: string, args: readonly string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
}

async function fetchGithubPulls(): Promise<unknown[]> {
  const res = await fetch(
    "https://api.github.com/repos/edwardkcyu/sf6-stats/pulls?state=all&per_page=50",
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "sf6-stats-spec-status",
      },
    },
  );
  if (!res.ok) {
    throw new Error(`GitHub API error: ${res.status} ${res.statusText}`);
  }
  const pulls = (await res.json()) as Array<{
    number: number;
    title: string;
    state: string;
    merged_at?: string | null;
    head?: { ref?: string };
  }>;
  return pulls.map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: pr.merged_at ? "MERGED" : String(pr.state).toUpperCase(),
    headRefName: pr.head?.ref ?? "",
    mergedAt: pr.merged_at ?? null,
  }));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let rootDir: string | undefined;
  let specFilter: string | undefined;
  let jsonMode = false;
  let ciMode = false;
  let githubMode = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--ci") {
      ciMode = true;
    } else if (arg === "--github") {
      githubMode = true;
    } else if (arg === "--root") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        console.error("ERROR: --root requires a directory argument.");
        process.exit(1);
      }
      rootDir = next;
      i++;
    } else if (arg === "--spec") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        console.error("ERROR: --spec requires a spec filename or path.");
        process.exit(1);
      }
      specFilter = basename(next);
      i++;
    } else {
      console.error(`ERROR: Unknown option '${arg}'.`);
      printUsage();
      process.exit(1);
    }
  }

  const report = checkSpecs({ rootDir });

  let matchedSpecs = report.specs;
  if (specFilter) {
    matchedSpecs = report.specs.filter(
      (s) => s.file.toLowerCase() === specFilter.toLowerCase(),
    );
    if (matchedSpecs.length === 0) {
      console.error(`ERROR: Spec '${specFilter}' not found under ${join(report.rootDir, "spec")}.`);
      process.exit(1);
    }
  }

  let githubPulls: unknown[] | undefined;
  if (githubMode) {
    try {
      githubPulls = await fetchGithubPulls();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  if (jsonMode) {
    const payload = {
      ok: report.ok,
      rootDir: report.rootDir,
      registry: report.registry,
      specs: matchedSpecs,
      errors: report.errors,
      ...(githubPulls ? { githubPulls } : {}),
    };
    console.log(JSON.stringify(payload, null, 2));
    if (!report.ok) {
      process.exit(1);
    }
    return;
  }

  console.log("=== Spec Registry Summary ===");
  console.log(
    `Active specs done: ${report.registry.computedDoneSpecs} / ${report.registry.computedActiveSpecs} (${report.registry.computedDonePrs} / ${report.registry.computedTotalPrs} tracked PRs merged)`,
  );
  console.log("");

  for (const spec of matchedSpecs) {
    console.log(
      `=== ${spec.relativePath} (${spec.docStatus ?? "UNKNOWN"} · ${spec.actualDone} / ${spec.actualTotal} PRs) ===`,
    );
    for (const row of spec.rows) {
      console.log(`  - ${row.pr} | ${row.status} | ${row.branchOrPr} | ${row.title}`);
    }
    console.log("");
  }

  if (!report.ok) {
    console.error("=== Validation Errors ===");
    for (const err of report.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `Verified spec registry & trackers: ${report.registry.computedDoneSpecs} / ${report.registry.computedActiveSpecs} active specs done (${report.registry.computedDonePrs} / ${report.registry.computedTotalPrs} PRs merged).`,
  );

  if (!ciMode) {
    const worktrees = runGitOutput(report.rootDir, ["worktree", "list"]);
    const commits =
      runGitOutput(report.rootDir, ["log", "main", "--oneline", "-n", "12"]) ||
      runGitOutput(report.rootDir, ["log", "HEAD", "--oneline", "-n", "12"]);

    if (worktrees) {
      console.log("");
      console.log("=== Active Git Worktrees ===");
      console.log(worktrees);
    }
    if (commits) {
      console.log("");
      console.log("=== Recent Commits ===");
      console.log(commits);
    }
  }

  if (githubPulls) {
    console.log("");
    console.log("=== Live GitHub PR States (edwardkcyu/sf6-stats) ===");
    console.log(JSON.stringify(githubPulls, null, 2));
  }
}

if (import.meta.main) {
  await main();
}
