import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  normalizeCharacterSlug,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  DEFAULT_PRIVATE_NOTES_PATH,
  RATING_SNAPSHOTS_FILENAME,
  getRatingSnapshotsPath,
  listArchiveFiles,
  openDatabase,
} from "../db";
import { loadPlayerConfig } from "../index";
import {
  DEFAULT_INBOX_DIR,
  ingestInbox,
  type IngestInboxResult,
} from "../ingest";
import {
  DEFAULT_EXPORT_CODEC,
  DEFAULT_EXPORT_DIR,
  MATCHES_PARQUET_FILENAME,
  SUMMARY_JSON_FILENAME,
  exportDatabase,
  type ExportCompressionCodec,
  type ExportResult,
} from "./export";
import { rebuildDatabase } from "./rebuild";

/** Expected local git identity enforced by `AGENTS.md`. */
export const EXPECTED_GIT_NAME = "edwardkcyu" as const;
export const EXPECTED_GIT_EMAIL = "edwardkcyu@gmail.com" as const;

const DEFAULT_REPO_ROOT = Bun.fileURLToPath(new URL("../../../../", import.meta.url));
const ARCHIVE_PHASE_FILE_RE = /^phase_\d+\.jsonl$/;
const FORBIDDEN_PATH_RE =
  /(^data\/private\/|^data\/inbox\/|\.db(-wal|-shm|-journal)?$|\.rebuild\.lock(-journal)?$|\.rebuild-[^/]+\.tmp(-wal|-shm|-journal)?$|\.sqlite|cookie|(^|\/)\.DS_Store$|(^|\/)\.env($|\.[^e]))/;
const SECRET_DIFF_RE = new RegExp(
  [
    "gh[opsu]_[A-Za-z0-9_]{10,}",
    "github_pat_[A-Za-z0-9_]{10,}",
    "BEGIN (OPENSSH|RSA|EC) PRIVATE KEY",
    `whakaata${"maori"}`,
  ].join("|"),
);

/** Result returned by running a git command. */
export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Injectable git command runner for `runSyncPipeline`. */
export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<GitCommandResult>;

/** Options configuring `runSyncPipeline`. */
export interface SyncOptions {
  push?: boolean;
  dryRun?: boolean;
  inboxDir?: string;
  moveProcessed?: boolean;
  dbPath?: string;
  archiveDir?: string;
  exportDir?: string;
  phasesConfigPath?: string;
  notesPath?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
  codec?: ExportCompressionCodec;
  repoDir?: string;
  remote?: string;
  branch?: string;
  commitMessage?: string;
  expectedGitName?: string;
  expectedGitEmail?: string;
  gitRunner?: GitCommandRunner;
}

/** Git commit & push outcome reported by `runSyncPipeline`. */
export interface SyncGitOutcome {
  attempted: boolean;
  dryRun: boolean;
  repoRoot: string | null;
  branch: string | null;
  remote: string | null;
  candidateFiles: string[];
  changedFiles: string[];
  stagedFiles: string[];
  committed: boolean;
  pushed: boolean;
  commitSha: string | null;
  skippedReason?: "push-not-requested" | "no-changes" | "dry-run";
}

/** Full result returned by `runSyncPipeline`. */
export interface SyncResult {
  ingest: IngestInboxResult;
  rebuiltFromArchive: boolean;
  export: ExportResult;
  git: SyncGitOutcome;
}

async function defaultGitRunner(
  args: readonly string[],
  cwd: string,
): Promise<GitCommandResult> {
  const sanitizedEnv: Record<string, string | undefined> = { ...process.env };
  delete sanitizedEnv.GIT_AUTHOR_NAME;
  delete sanitizedEnv.GIT_AUTHOR_EMAIL;
  delete sanitizedEnv.GIT_COMMITTER_NAME;
  delete sanitizedEnv.GIT_COMMITTER_EMAIL;
  delete sanitizedEnv.EMAIL;

  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: sanitizedEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  const rel = relative(rootDir, targetPath);
  if (
    rel.length === 0 ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    isAbsolute(rel)
  ) {
    throw new Error(`Sync path '${targetPath}' must reside inside git repository '${rootDir}'`);
  }
  return rel.split(sep).join("/");
}

function validateGitRefToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid ${label}: '${value}'`);
  }
  return trimmed;
}

async function runGitChecked(
  runner: GitCommandRunner,
  args: readonly string[],
  cwd: string,
  label: string,
): Promise<string> {
  const res = await runner(args, cwd);
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(`git ${label} failed: ${detail}`);
  }
  return res.stdout.trim();
}

async function resolveCanonicalOrParent(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    const abs = resolve(targetPath);
    try {
      return join(await realpath(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

async function resolveSafeAllowlist(params: {
  repoRoot: string;
  archiveDir: string;
  exportDir: string;
}): Promise<string[]> {
  const [canonRepo, canonArchive, canonExport] = await Promise.all([
    realpath(params.repoRoot),
    resolveCanonicalOrParent(params.archiveDir),
    realpath(params.exportDir),
  ]);

  const relArchive = toPosixRelative(canonRepo, canonArchive);
  const relExport = toPosixRelative(canonRepo, canonExport);

  const candidates: string[] = [];
  const archiveFiles = await listArchiveFiles(canonArchive);
  for (const fullPath of archiveFiles) {
    const name = basename(fullPath);
    if (ARCHIVE_PHASE_FILE_RE.test(name)) {
      candidates.push(`${relArchive}/${name}`);
    }
  }

  const snapshotsPath = join(canonArchive, RATING_SNAPSHOTS_FILENAME);
  if (await Bun.file(snapshotsPath).exists()) {
    candidates.push(`${relArchive}/${RATING_SNAPSHOTS_FILENAME}`);
  }

  for (const exportFile of [MATCHES_PARQUET_FILENAME, SUMMARY_JSON_FILENAME]) {
    const fullPath = join(canonExport, exportFile);
    if (await Bun.file(fullPath).exists()) {
      candidates.push(`${relExport}/${exportFile}`);
    }
  }

  for (const relPath of candidates) {
    if (FORBIDDEN_PATH_RE.test(relPath)) {
      throw new Error(`Refusing to stage forbidden path: ${relPath}`);
    }
  }

  return Array.from(new Set(candidates)).sort((a, b) => a.localeCompare(b));
}

function parsePorcelainPaths(output: string): string[] {
  const paths: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    const rawPath = rawLine.slice(3).trim();
    const arrowIndex = rawPath.indexOf(" -> ");
    paths.push(arrowIndex >= 0 ? rawPath.slice(arrowIndex + 4) : rawPath);
  }
  return paths;
}

/**
 * Executes the end-to-end sync pipeline:
 * 1. Ingests `data/inbox/*.json` idempotently.
 * 2. Ensures SQLite DB exists (rebuilding from `data/archive/*.jsonl` if needed).
 * 3. Exports sanitized `matches.parquet` and `summary.json`.
 * 4. When `push: true`, verifies local `edwardkcyu` git identity, stages ONLY allowlisted
 *    archive/export artifacts, runs public-repo safety checks, commits, and pushes.
 */
export async function runSyncPipeline(options: SyncOptions = {}): Promise<SyncResult> {
  const inboxDir = options.inboxDir ?? DEFAULT_INBOX_DIR;
  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const exportDir = options.exportDir ?? DEFAULT_EXPORT_DIR;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const codec = options.codec ?? DEFAULT_EXPORT_CODEC;

  let trackedCfnId = options.trackedCfnId;
  let primaryCharId = options.primaryCharId;
  if (trackedCfnId === undefined || primaryCharId === undefined) {
    try {
      const playerConfig = await loadPlayerConfig();
      trackedCfnId ??= playerConfig.cfnId;
      primaryCharId ??= playerConfig.mainChar;
    } catch {
      // Fallback to shared defaults when config/player.json is absent.
    }
  }
  trackedCfnId ??= DEFAULT_CFN_ID;
  primaryCharId =
    primaryCharId !== undefined
      ? (normalizeCharacterSlug(primaryCharId) ?? primaryCharId.trim().toLowerCase())
      : DEFAULT_MAIN_CHAR;

  const ingest = await ingestInbox({
    inboxDir,
    dbPath,
    archiveDir,
    phasesConfigPath,
    notesPath,
    moveProcessed: options.moveProcessed,
    trackedCfnId,
    primaryCharId,
  });

  if (ingest.filesFailed > 0) {
    const failedList = ingest.outcomes
      .filter((o) => !o.ok)
      .map((o) => `${basename(o.filePath)} (${o.error ?? "unknown error"})`)
      .join("; ");
    throw new Error(`Sync aborted: ${ingest.filesFailed} inbox file(s) failed: ${failedList}`);
  }

  let rebuiltFromArchive = false;
  if (dbPath !== ":memory:" && !(await Bun.file(dbPath).exists())) {
    const [archiveFiles, hasSnapshotArchive] = await Promise.all([
      listArchiveFiles(archiveDir),
      Bun.file(getRatingSnapshotsPath(archiveDir)).exists(),
    ]);
    if (archiveFiles.length === 0 && !hasSnapshotArchive) {
      throw new Error(
        `Database not found at ${dbPath} and no archive files exist in ${archiveDir}.`,
      );
    }
    await rebuildDatabase({
      dbPath,
      archiveDir,
      notesPath,
      phasesConfigPath,
      trackedCfnId,
      primaryCharId,
    });
    rebuiltFromArchive = true;
  }

  let preservedGeneratedAt: string | undefined;
  if (
    ingest.insertedCount === 0 &&
    ingest.archivedCount === 0 &&
    ingest.snapshotsArchived === 0 &&
    !rebuiltFromArchive
  ) {
    const existingSummaryFile = Bun.file(join(exportDir, SUMMARY_JSON_FILENAME));
    if (await existingSummaryFile.exists()) {
      try {
        const parsed = (await existingSummaryFile.json()) as { generatedAt?: unknown };
        if (typeof parsed.generatedAt === "string" && parsed.generatedAt.length > 0) {
          preservedGeneratedAt = parsed.generatedAt;
        }
      } catch {
        // Ignore malformed existing summary.json and regenerate fresh timestamp.
      }
    }
  }

  let exportResult: ExportResult;
  const db = openDatabase({ path: dbPath, applySchema: false });
  try {
    exportResult = await exportDatabase(db, {
      outDir: exportDir,
      cfnId: trackedCfnId,
      mainChar: primaryCharId,
      codec,
      generatedAt: preservedGeneratedAt,
    });
  } finally {
    db.close();
  }

  if (options.push !== true) {
    return {
      ingest,
      rebuiltFromArchive,
      export: exportResult,
      git: {
        attempted: false,
        dryRun: options.dryRun === true,
        repoRoot: null,
        branch: null,
        remote: null,
        candidateFiles: [],
        changedFiles: [],
        stagedFiles: [],
        committed: false,
        pushed: false,
        commitSha: null,
        skippedReason: "push-not-requested",
      },
    };
  }

  const runner = options.gitRunner ?? defaultGitRunner;
  const repoStartDir = options.repoDir ?? DEFAULT_REPO_ROOT;
  const repoRoot = await runGitChecked(
    runner,
    ["rev-parse", "--show-toplevel"],
    repoStartDir,
    "rev-parse --show-toplevel",
  );

  const expectedName = options.expectedGitName ?? EXPECTED_GIT_NAME;
  const expectedEmail = options.expectedGitEmail ?? EXPECTED_GIT_EMAIL;
  const [actualName, actualEmail] = await Promise.all([
    runner(["config", "--local", "user.name"], repoRoot).then((r) => r.stdout.trim()),
    runner(["config", "--local", "user.email"], repoRoot).then((r) => r.stdout.trim()),
  ]);
  if (actualName !== expectedName || actualEmail !== expectedEmail) {
    throw new Error(
      `Local git identity must be '${expectedName} <${expectedEmail}>', got '${actualName} <${actualEmail}>'. Run ./.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh first.`,
    );
  }

  const candidateFiles = await resolveSafeAllowlist({
    repoRoot,
    archiveDir,
    exportDir,
  });
  const candidateSet = new Set(candidateFiles);

  const preStagedRaw = await runGitChecked(
    runner,
    ["diff", "--cached", "--name-only"],
    repoRoot,
    "diff --cached --name-only",
  );
  const preStaged = preStagedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const unexpectedPreStaged = preStaged.filter((file) => !candidateSet.has(file));
  if (unexpectedPreStaged.length > 0) {
    throw new Error(
      `Refusing to run sf6 sync --push with unrelated staged files: ${unexpectedPreStaged.join(", ")}`,
    );
  }

async function getUnpushedCommitCount(
  runner: GitCommandRunner,
  repoRoot: string,
  remote: string,
  branch: string,
): Promise<number> {
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const refCheck = await runner(["rev-parse", "--verify", "--quiet", remoteRef], repoRoot);
  if (refCheck.exitCode !== 0) {
    return 0;
  }
  const countRaw = await runGitChecked(
    runner,
    ["rev-list", "--count", `${remoteRef}..HEAD`],
    repoRoot,
    "rev-list --count",
  );
  const count = Number(countRaw);
  return Number.isFinite(count) ? count : 0;
}

async function verifyOutgoingCommitsSafe(params: {
  runner: GitCommandRunner;
  repoRoot: string;
  remote: string;
  branch: string;
  candidateSet: ReadonlySet<string>;
  expectedEmail: string;
}): Promise<void> {
  const { runner, repoRoot, remote, branch, candidateSet, expectedEmail } = params;
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const refCheck = await runner(["rev-parse", "--verify", "--quiet", remoteRef], repoRoot);
  if (refCheck.exitCode !== 0) {
    return;
  }

  const range = `${remoteRef}..HEAD`;
  const changedRaw = await runGitChecked(
    runner,
    ["diff", "--name-only", range],
    repoRoot,
    "diff --name-only outgoing",
  );
  const changedFiles = changedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const file of changedFiles) {
    if (!candidateSet.has(file) || FORBIDDEN_PATH_RE.test(file)) {
      throw new Error(
        `Public-safety check blocked push: outgoing commit range includes unapproved file '${file}'.`,
      );
    }
  }

  const authorsRaw = await runGitChecked(
    runner,
    ["log", "--format=%ae|%ce", range],
    repoRoot,
    "log outgoing identities",
  );
  for (const line of authorsRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [authorEmail, committerEmail] = trimmed.split("|");
    if (authorEmail !== expectedEmail || committerEmail !== expectedEmail) {
      throw new Error(
        `Public-safety check blocked push: outgoing commit identity '${trimmed}' does not match '${expectedEmail}'.`,
      );
    }
  }

  const textFiles = changedFiles.filter((file) => !file.endsWith(".parquet"));
  if (textFiles.length > 0) {
    const outgoingDiff = await runGitChecked(
      runner,
      ["diff", range, "--", ...textFiles],
      repoRoot,
      "diff outgoing",
    );
    if (SECRET_DIFF_RE.test(outgoingDiff)) {
      throw new Error(
        "Public-safety check blocked push: outgoing diff contains a potential secret or private pattern.",
      );
    }
  }
}

  const remote = validateGitRefToken(options.remote ?? "origin", "remote");
  const checkedOutBranch = await runGitChecked(
    runner,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    repoRoot,
    "rev-parse --abbrev-ref HEAD",
  );
  if (checkedOutBranch === "HEAD") {
    throw new Error("Cannot push from a detached HEAD; checkout a branch first.");
  }
  const requestedBranch =
    options.branch !== undefined ? validateGitRefToken(options.branch, "branch") : checkedOutBranch;
  if (requestedBranch !== checkedOutBranch) {
    throw new Error(
      `Requested --branch '${requestedBranch}' does not match checked-out branch '${checkedOutBranch}'.`,
    );
  }
  const currentBranch = checkedOutBranch;

  const statusOutput =
    candidateFiles.length > 0
      ? await runGitChecked(
          runner,
          ["status", "--porcelain", "--", ...candidateFiles],
          repoRoot,
          "status --porcelain",
        )
      : "";
  const changedFiles = parsePorcelainPaths(statusOutput);

  if (options.dryRun === true) {
    return {
      ingest,
      rebuiltFromArchive,
      export: exportResult,
      git: {
        attempted: true,
        dryRun: true,
        repoRoot,
        branch: currentBranch,
        remote,
        candidateFiles,
        changedFiles,
        stagedFiles: [],
        committed: false,
        pushed: false,
        commitSha: null,
        skippedReason: changedFiles.length === 0 ? "no-changes" : "dry-run",
      },
    };
  }

  if (candidateFiles.length > 0) {
    await runGitChecked(runner, ["add", "--", ...candidateFiles], repoRoot, "add");
  }

  const stagedRaw = await runGitChecked(
    runner,
    ["diff", "--cached", "--name-only"],
    repoRoot,
    "diff --cached --name-only",
  );
  const stagedFiles = stagedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (stagedFiles.length === 0) {
    const unpushedCount = await getUnpushedCommitCount(runner, repoRoot, remote, currentBranch);
    if (unpushedCount > 0) {
      await verifyOutgoingCommitsSafe({
        runner,
        repoRoot,
        remote,
        branch: currentBranch,
        candidateSet,
        expectedEmail,
      });
      const headSha = await runGitChecked(
        runner,
        ["rev-parse", "--short", "HEAD"],
        repoRoot,
        "rev-parse --short HEAD",
      );
      await runGitChecked(
        runner,
        ["push", remote, `HEAD:refs/heads/${currentBranch}`],
        repoRoot,
        "push",
      );
      return {
        ingest,
        rebuiltFromArchive,
        export: exportResult,
        git: {
          attempted: true,
          dryRun: false,
          repoRoot,
          branch: currentBranch,
          remote,
          candidateFiles,
          changedFiles: [],
          stagedFiles: [],
          committed: false,
          pushed: true,
          commitSha: headSha,
        },
      };
    }

    return {
      ingest,
      rebuiltFromArchive,
      export: exportResult,
      git: {
        attempted: true,
        dryRun: false,
        repoRoot,
        branch: currentBranch,
        remote,
        candidateFiles,
        changedFiles: [],
        stagedFiles: [],
        committed: false,
        pushed: false,
        commitSha: null,
        skippedReason: "no-changes",
      },
    };
  }

  for (const staged of stagedFiles) {
    if (!candidateSet.has(staged) || FORBIDDEN_PATH_RE.test(staged)) {
      await runner(["reset", "HEAD", "--", ...stagedFiles], repoRoot);
      throw new Error(`Public-safety check blocked forbidden staged file: ${staged}`);
    }
  }

  const textFilesToScan = stagedFiles.filter((file) => !file.endsWith(".parquet"));
  if (textFilesToScan.length > 0) {
    const stagedDiff = await runGitChecked(
      runner,
      ["diff", "--cached", "--", ...textFilesToScan],
      repoRoot,
      "diff --cached",
    );
    if (SECRET_DIFF_RE.test(stagedDiff)) {
      await runner(["reset", "HEAD", "--", ...stagedFiles], repoRoot);
      throw new Error(
        "Public-safety check blocked commit: staged archive/summary diff contains a potential secret or private pattern.",
      );
    }
  }

  const commitMessage =
    options.commitMessage?.trim() ||
    `data(sync): update match archive and web exports (${exportResult.matchCount} matches)`;
  await runGitChecked(runner, ["commit", "-m", commitMessage], repoRoot, "commit");
  const commitSha = await runGitChecked(
    runner,
    ["rev-parse", "--short", "HEAD"],
    repoRoot,
    "rev-parse --short HEAD",
  );
  await verifyOutgoingCommitsSafe({
    runner,
    repoRoot,
    remote,
    branch: currentBranch,
    candidateSet,
    expectedEmail,
  });
  await runGitChecked(
    runner,
    ["push", remote, `HEAD:refs/heads/${currentBranch}`],
    repoRoot,
    "push",
  );

  return {
    ingest,
    rebuiltFromArchive,
    export: exportResult,
    git: {
      attempted: true,
      dryRun: false,
      repoRoot,
      branch: currentBranch,
      remote,
      candidateFiles,
      changedFiles,
      stagedFiles,
      committed: true,
      pushed: true,
      commitSha,
    },
  };
}

function parseFlagValue(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return value;
}

function parseCodecFlag(raw: string): ExportCompressionCodec {
  const upper = raw.trim().toUpperCase();
  if (upper === "SNAPPY" || upper === "ZSTD" || upper === "UNCOMPRESSED") {
    return upper;
  }
  throw new Error(`Invalid --codec value '${raw}'. Expected snappy, zstd, or uncompressed.`);
}

function formatSyncHelp(): string {
  return [
    "Usage: bun run sf6 sync [options]",
    "",
    "Options:",
    "  --push              Commit & push updated archive/*.jsonl + export/* to GitHub",
    "  --dry-run           Show allowlisted archive/export changes without committing or pushing",
    "  --inbox <dir>       Inbox directory (default: data/inbox)",
    "  --move-processed    Move processed inbox JSON files to data/inbox/processed/",
    "  --db <path>         SQLite database path (default: data/sf6_stats.db)",
    "  --archive <dir>     Archive directory (default: data/archive)",
    "  --out <dir>         Export output directory (default: data/export)",
    "  --phases <path>     Phases config JSON (default: config/phases.json)",
    "  --notes <path>      Private notes overlay JSON (default: data/private/notes.json)",
    "  --char <slug>       Primary character for summary scope (default: config/player.json)",
    "  --codec <name>      Parquet compression codec: snappy | zstd | uncompressed",
    "  --remote <name>     Git remote for --push (default: origin)",
    "  --branch <name>     Git branch for --push (default: current checked-out branch)",
    "  --message <msg>     Custom git commit message",
    "  --json              Output structured JSON result",
    "  --help, -h          Show help for sync",
  ].join("\n");
}

/** CLI handler for `bun run sf6 sync`. */
export async function runSyncCommand(args: readonly string[]): Promise<number> {
  const options: SyncOptions = {};
  let jsonOutput = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      switch (flag) {
        case "--help":
        case "-h":
          console.log(formatSyncHelp());
          return 0;
        case "--push":
          options.push = true;
          break;
        case "--dry-run":
          options.dryRun = true;
          break;
        case "--move-processed":
          options.moveProcessed = true;
          break;
        case "--inbox":
          options.inboxDir = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--db":
          options.dbPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--archive":
          options.archiveDir = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--out":
        case "--export-dir":
          options.exportDir = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--phases":
          options.phasesConfigPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--notes":
          options.notesPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--char":
          options.primaryCharId = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--codec":
          options.codec = parseCodecFlag(parseFlagValue(value, flag));
          i += 1;
          break;
        case "--remote":
          options.remote = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--branch":
          options.branch = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--message":
          options.commitMessage = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--json":
          jsonOutput = true;
          break;
        default:
          throw new Error(`Unknown flag for sync: ${flag}`);
      }
    }

    const result = await runSyncPipeline(options);

    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const lines = [
        `Sync ingest: ${result.ingest.filesProcessed} file(s), +${result.ingest.insertedCount} inserted, ${result.ingest.duplicateCount} duplicate(s)`,
        `Sync export: ${result.export.matchCount} matches -> ${result.export.parquetPath} & ${result.export.summaryPath}`,
      ];
      if (result.rebuiltFromArchive) {
        lines.push("  Hydrated missing SQLite database from archive/*.jsonl before export.");
      }
      if (!result.git.attempted) {
        lines.push("Git push: skipped (pass --push to commit & push archive/export updates).");
      } else if (result.git.dryRun) {
        lines.push(
          `Git dry-run (${result.git.remote}/${result.git.branch}): ${result.git.changedFiles.length} changed allowlisted file(s)`,
        );
      } else if (result.git.skippedReason === "no-changes") {
        lines.push("Git push: no archive or export changes to commit.");
      } else {
        lines.push(
          `Git push: committed ${result.git.commitSha} (${result.git.stagedFiles.length} file(s)) -> ${result.git.remote}/${result.git.branch}`,
        );
      }
      console.log(lines.join("\n"));
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
