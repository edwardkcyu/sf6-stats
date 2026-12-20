import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR, normalizeCharacterSlug } from "@sf6-stats/shared";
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
import { DEFAULT_INBOX_DIR, ingestInbox, type IngestInboxResult } from "../ingest";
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
  ].join("|"),
);

/** Result returned by running a git command. */
export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Injectable git command runner for `runSyncPipeline`. */
export type GitCommandRunner = (args: readonly string[], cwd: string) => Promise<GitCommandResult>;

/** Injectable GitHub PR CLI runner (`gh-edwardkcyu.sh`) for `runSyncPipeline`. */
export type PrCommandRunner = (args: readonly string[], cwd: string) => Promise<GitCommandResult>;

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
  baseBranch?: string;
  direct?: boolean;
  commitMessage?: string;
  expectedGitName?: string;
  expectedGitEmail?: string;
  gitRunner?: GitCommandRunner;
  prRunner?: PrCommandRunner;
  now?: Date;
}

/** Git commit & push outcome reported by `runSyncPipeline`. */
export interface SyncGitOutcome {
  attempted: boolean;
  dryRun: boolean;
  repoRoot: string | null;
  branch: string | null;
  baseBranch?: string | null;
  remote: string | null;
  prMode?: boolean;
  prUrl?: string | null;
  prCreated?: boolean;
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

async function defaultGitRunner(args: readonly string[], cwd: string): Promise<GitCommandResult> {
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

async function createDefaultPrRunner(ghUser: string): Promise<PrCommandRunner> {
  return async (args: readonly string[], cwd: string): Promise<GitCommandResult> => {
    const tokenProc = Bun.spawn(["gh", "auth", "token", "--user", ghUser], {
      cwd,
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [tokenStdout, tokenStderr, tokenExitCode] = await Promise.all([
      new Response(tokenProc.stdout).text(),
      new Response(tokenProc.stderr).text(),
      tokenProc.exited,
    ]);
    const token = tokenStdout.trim();
    if (tokenExitCode !== 0 || token.length === 0) {
      const detail = tokenStderr.trim() || `exit code ${tokenExitCode}`;
      throw new Error(
        `Failed to resolve GitHub CLI token for '${ghUser}': ${detail}. Run \`gh auth login\` for '${ghUser}'.`,
      );
    }

    const proc = Bun.spawn(["gh", ...args], {
      cwd,
      env: { ...process.env, GH_TOKEN: token },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  };
}

/** Extracts `owner/repo` from a GitHub SSH or HTTPS remote URL, or returns `null` for non-GitHub remotes. */
export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      trimmed,
    );
  return match ? match[1]! : null;
}

/** Formats a UTC branch name for automated `sf6 sync --push` PRs (e.g. `data-sync-20261207-164800`). */
export function formatSyncBranchName(now: Date = new Date()): string {
  const iso = now.toISOString();
  const datePart = iso.slice(0, 10).replaceAll("-", "");
  const timePart = iso.slice(11, 19).replaceAll(":", "");
  return `data-sync-${datePart}-${timePart}`;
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

  async function resolveComparisonRef(
    runner: GitCommandRunner,
    repoRoot: string,
    remote: string,
    baseBranch: string,
    checkedOutBranch: string,
  ): Promise<string | null> {
    const remoteRef = `refs/remotes/${remote}/${baseBranch}`;
    const remoteCheck = await runner(["rev-parse", "--verify", "--quiet", remoteRef], repoRoot);
    if (remoteCheck.exitCode === 0) {
      return remoteRef;
    }
    if (checkedOutBranch !== baseBranch) {
      const localBaseRef = `refs/heads/${baseBranch}`;
      const localCheck = await runner(["rev-parse", "--verify", "--quiet", localBaseRef], repoRoot);
      if (localCheck.exitCode === 0) {
        return localBaseRef;
      }
    }
    return null;
  }

  async function getUnpushedCommitCountForRef(
    runner: GitCommandRunner,
    repoRoot: string,
    comparisonRef: string | null,
  ): Promise<number> {
    if (comparisonRef === null) {
      return 0;
    }
    const countRaw = await runGitChecked(
      runner,
      ["rev-list", "--count", `${comparisonRef}..HEAD`],
      repoRoot,
      "rev-list --count",
    );
    const count = Number(countRaw);
    return Number.isFinite(count) ? count : 0;
  }

  async function verifyOutgoingCommitsSafe(params: {
    runner: GitCommandRunner;
    repoRoot: string;
    comparisonRef: string | null;
    candidateSet: ReadonlySet<string>;
    expectedEmail: string;
  }): Promise<void> {
    const { runner, repoRoot, comparisonRef, candidateSet, expectedEmail } = params;
    if (comparisonRef === null) {
      return;
    }

    const range = `${comparisonRef}..HEAD`;
    const changedRaw = await runGitChecked(
      runner,
      ["log", "--format=", "--name-only", range],
      repoRoot,
      "log --name-only outgoing",
    );
    const changedFiles = Array.from(
      new Set(
        changedRaw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      ),
    );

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
        ["log", "-p", "--format=", range, "--", ...textFiles],
        repoRoot,
        "log -p outgoing",
      );
      if (SECRET_DIFF_RE.test(outgoingDiff)) {
        throw new Error(
          "Public-safety check blocked push: outgoing diff contains a potential secret or private pattern.",
        );
      }
    }
  }

  async function localBranchExists(
    runner: GitCommandRunner,
    repoRoot: string,
    branchName: string,
  ): Promise<boolean> {
    const check = await runner(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`],
      repoRoot,
    );
    return check.exitCode === 0;
  }

  async function resolveUniqueSyncBranchName(
    runner: GitCommandRunner,
    repoRoot: string,
    now?: Date,
  ): Promise<string> {
    const baseName = formatSyncBranchName(now);
    if (!(await localBranchExists(runner, repoRoot, baseName))) {
      return baseName;
    }
    for (let suffix = 2; suffix <= 100; suffix += 1) {
      const candidate = `${baseName}-${suffix}`;
      if (!(await localBranchExists(runner, repoRoot, candidate))) {
        return candidate;
      }
    }
    throw new Error(`Could not allocate a unique sync branch name starting with '${baseName}'.`);
  }

  async function ensureSyncPullRequest(params: {
    prRunner: PrCommandRunner;
    repoRoot: string;
    repoSlug: string | null;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ prUrl: string; prCreated: boolean }> {
    const { prRunner, repoRoot, repoSlug, baseBranch, headBranch, title, body } = params;
    const repoArgs = repoSlug !== null ? ["--repo", repoSlug] : [];
    const listRes = await prRunner(
      [
        "pr",
        "list",
        ...repoArgs,
        "--head",
        headBranch,
        "--base",
        baseBranch,
        "--state",
        "open",
        "--json",
        "url",
        "--limit",
        "1",
      ],
      repoRoot,
    );
    if (listRes.exitCode !== 0) {
      const detail =
        listRes.stderr.trim() || listRes.stdout.trim() || `exit code ${listRes.exitCode}`;
      throw new Error(`gh pr list failed: ${detail}`);
    }

    const listStdout = listRes.stdout.trim();
    if (listStdout.length > 0) {
      let existing: Array<{ url?: unknown }>;
      try {
        existing = JSON.parse(listStdout) as Array<{ url?: unknown }>;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`gh pr list returned unparseable JSON: ${msg}`, { cause: error });
      }
      const existingUrl = existing[0]?.url;
      if (typeof existingUrl === "string" && existingUrl.trim().length > 0) {
        return { prUrl: existingUrl.trim(), prCreated: false };
      }
    }

    const createRes = await prRunner(
      [
        "pr",
        "create",
        ...repoArgs,
        "--base",
        baseBranch,
        "--head",
        headBranch,
        "--title",
        title,
        "--body",
        body,
      ],
      repoRoot,
    );
    if (createRes.exitCode !== 0) {
      const detail =
        createRes.stderr.trim() || createRes.stdout.trim() || `exit code ${createRes.exitCode}`;
      throw new Error(`gh pr create failed: ${detail}`);
    }

    const urlMatch = /https:\/\/\S+/.exec(createRes.stdout);
    const prUrl = urlMatch ? urlMatch[0] : createRes.stdout.trim();
    return { prUrl, prCreated: true };
  }

  const remote = validateGitRefToken(options.remote ?? "origin", "remote");
  const baseBranch = validateGitRefToken(options.baseBranch ?? "main", "base branch");
  const prMode = options.direct !== true;
  const prRunner = options.prRunner ?? (await createDefaultPrRunner(expectedName));

  const checkedOutBranch = await runGitChecked(
    runner,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    repoRoot,
    "rev-parse --abbrev-ref HEAD",
  );
  if (checkedOutBranch === "HEAD") {
    throw new Error("Cannot push from a detached HEAD; checkout a branch first.");
  }

  const isProtectedHead = checkedOutBranch === baseBranch || checkedOutBranch === "main";
  let targetBranch: string;
  let comparisonRef: string | null;
  let repoSlug: string | null = null;
  let branchedFromBase = false;
  let sourceBaseBranch: string | null = null;
  let rescuedBaseSha: string | null = null;
  let hadUnpushedOnBase = false;

  if (!prMode) {
    const requestedBranch =
      options.branch !== undefined
        ? validateGitRefToken(options.branch, "branch")
        : checkedOutBranch;
    if (requestedBranch !== checkedOutBranch) {
      throw new Error(
        `Requested --branch '${requestedBranch}' does not match checked-out branch '${checkedOutBranch}'.`,
      );
    }
    targetBranch = checkedOutBranch;
    comparisonRef = await resolveComparisonRef(
      runner,
      repoRoot,
      remote,
      targetBranch,
      checkedOutBranch,
    );
  } else {
    comparisonRef = await resolveComparisonRef(
      runner,
      repoRoot,
      remote,
      baseBranch,
      checkedOutBranch,
    );
    if (comparisonRef === null) {
      throw new Error(
        `Base '${baseBranch}' is not available as '${remote}/${baseBranch}'. Run \`git fetch ${remote} ${baseBranch}\` before pushing.`,
      );
    }
    const remoteUrlRes = await runner(["remote", "get-url", remote], repoRoot);
    if (remoteUrlRes.exitCode === 0) {
      repoSlug = parseGitHubRepoSlug(remoteUrlRes.stdout);
    }

    if (isProtectedHead) {
      if (options.branch !== undefined) {
        const requestedBranch = validateGitRefToken(options.branch, "branch");
        if (requestedBranch === baseBranch || requestedBranch === "main") {
          throw new Error(
            `Cannot use protected base branch '${requestedBranch}' as PR head branch; omit --branch for an automatic data-sync branch or pass --direct.`,
          );
        }
        if (await localBranchExists(runner, repoRoot, requestedBranch)) {
          throw new Error(
            `Branch '${requestedBranch}' already exists; choose a new --branch name or check it out first.`,
          );
        }
        targetBranch = requestedBranch;
      } else {
        targetBranch = await resolveUniqueSyncBranchName(runner, repoRoot, options.now);
      }
    } else {
      if (options.branch !== undefined) {
        const requestedBranch = validateGitRefToken(options.branch, "branch");
        if (requestedBranch !== checkedOutBranch) {
          throw new Error(
            `Requested --branch '${requestedBranch}' does not match checked-out branch '${checkedOutBranch}'.`,
          );
        }
      }
      targetBranch = checkedOutBranch;
    }
  }

  const unpushedCount = await getUnpushedCommitCountForRef(runner, repoRoot, comparisonRef);
  if (unpushedCount > 0) {
    await verifyOutgoingCommitsSafe({
      runner,
      repoRoot,
      comparisonRef,
      candidateSet,
      expectedEmail,
    });
  }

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

  if (changedFiles.length === 0 && unpushedCount === 0) {
    return {
      ingest,
      rebuiltFromArchive,
      export: exportResult,
      git: {
        attempted: true,
        dryRun: options.dryRun === true,
        repoRoot,
        branch: targetBranch,
        baseBranch: prMode ? baseBranch : null,
        remote,
        prMode,
        prUrl: null,
        prCreated: false,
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

  if (options.dryRun === true) {
    return {
      ingest,
      rebuiltFromArchive,
      export: exportResult,
      git: {
        attempted: true,
        dryRun: true,
        repoRoot,
        branch: targetBranch,
        baseBranch: prMode ? baseBranch : null,
        remote,
        prMode,
        prUrl: null,
        prCreated: false,
        candidateFiles,
        changedFiles,
        stagedFiles: [],
        committed: false,
        pushed: false,
        commitSha: null,
        skippedReason: "dry-run",
      },
    };
  }

  if (prMode && isProtectedHead) {
    sourceBaseBranch = checkedOutBranch;
    hadUnpushedOnBase = unpushedCount > 0;
    if (hadUnpushedOnBase) {
      rescuedBaseSha = await runGitChecked(
        runner,
        ["rev-parse", "HEAD"],
        repoRoot,
        "rev-parse HEAD",
      );
    }
    await runGitChecked(runner, ["checkout", "-b", targetBranch], repoRoot, "checkout -b");
    branchedFromBase = true;
  }

  const rollbackCreatedBranch = async (): Promise<void> => {
    if (!branchedFromBase || sourceBaseBranch === null) {
      return;
    }
    await runner(["checkout", sourceBaseBranch], repoRoot);
    await runner(["branch", "-D", targetBranch], repoRoot);
  };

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

  for (const staged of stagedFiles) {
    if (!candidateSet.has(staged) || FORBIDDEN_PATH_RE.test(staged)) {
      await runner(["reset", "HEAD", "--", ...stagedFiles], repoRoot);
      await rollbackCreatedBranch();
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
      await rollbackCreatedBranch();
      throw new Error(
        "Public-safety check blocked commit: staged archive/summary diff contains a potential secret or private pattern.",
      );
    }
  }

  const commitMessage =
    options.commitMessage?.trim() ||
    `data(sync): update match archive and web exports (${exportResult.matchCount} matches)`;

  let committed = false;
  if (stagedFiles.length > 0) {
    await runGitChecked(runner, ["commit", "-m", commitMessage], repoRoot, "commit");
    committed = true;
  }

  const commitSha = await runGitChecked(
    runner,
    ["rev-parse", "--short", "HEAD"],
    repoRoot,
    "rev-parse --short HEAD",
  );

  await verifyOutgoingCommitsSafe({
    runner,
    repoRoot,
    comparisonRef,
    candidateSet,
    expectedEmail,
  });

  await runGitChecked(
    runner,
    ["push", ...(prMode ? ["-u"] : []), remote, `HEAD:refs/heads/${targetBranch}`],
    repoRoot,
    "push",
  );

  if (
    branchedFromBase &&
    hadUnpushedOnBase &&
    sourceBaseBranch !== null &&
    rescuedBaseSha !== null
  ) {
    const remoteBaseRef = `refs/remotes/${remote}/${sourceBaseBranch}`;
    const [remoteBaseCheck, currentSourceShaRes] = await Promise.all([
      runner(["rev-parse", "--verify", "--quiet", remoteBaseRef], repoRoot),
      runner(["rev-parse", "--verify", "--quiet", `refs/heads/${sourceBaseBranch}`], repoRoot),
    ]);
    if (
      remoteBaseCheck.exitCode === 0 &&
      currentSourceShaRes.exitCode === 0 &&
      currentSourceShaRes.stdout.trim() === rescuedBaseSha
    ) {
      await runGitChecked(
        runner,
        ["branch", "-f", sourceBaseBranch, remoteBaseRef],
        repoRoot,
        "branch -f",
      );
    }
  }

  let prUrl: string | null = null;
  let prCreated = false;
  if (prMode) {
    try {
      const prBody = [
        "Automated `sf6 sync --push` archive & web export update.",
        "",
        `- Matches exported: ${exportResult.matchCount}`,
        `- Phases: ${exportResult.phaseCount} | Sessions: ${exportResult.sessionCount}`,
        `- Public-safety verified for \`${expectedEmail}\``,
      ].join("\n");
      const prResult = await ensureSyncPullRequest({
        prRunner,
        repoRoot,
        repoSlug,
        baseBranch,
        headBranch: targetBranch,
        title: commitMessage,
        body: prBody,
      });
      prUrl = prResult.prUrl;
      prCreated = prResult.prCreated;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Pushed branch '${targetBranch}' to '${remote}', but failed to create/check PR against '${baseBranch}': ${msg}`,
        { cause: error },
      );
    }
  }

  return {
    ingest,
    rebuiltFromArchive,
    export: exportResult,
    git: {
      attempted: true,
      dryRun: false,
      repoRoot,
      branch: targetBranch,
      baseBranch: prMode ? baseBranch : null,
      remote,
      prMode,
      prUrl,
      prCreated,
      candidateFiles,
      changedFiles,
      stagedFiles,
      committed,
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
    "  --push              Commit & push updated archive/*.jsonl + export/* via a PR branch",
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
    "  --branch <name>     PR head branch (auto data-sync-<ts> from main) or branch for --direct",
    "  --base <name>       Target base branch for PR creation (default: main)",
    "  --direct            Push directly to current branch instead of opening a PR",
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
        case "--base":
          options.baseBranch = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--direct":
          options.direct = true;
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
      } else if (result.git.prMode) {
        const prAction = result.git.prCreated ? "opened PR" : "updated PR";
        const prSuffix = result.git.prUrl ? ` (${prAction}: ${result.git.prUrl})` : "";
        const commitInfo = result.git.committed
          ? `committed ${result.git.commitSha} (${result.git.stagedFiles.length} file(s))`
          : `pushed ${result.git.commitSha}`;
        lines.push(
          `Git push: ${commitInfo} -> ${result.git.remote}/${result.git.branch}${prSuffix}`,
        );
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
