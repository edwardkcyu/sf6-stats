export const SELF_PATH = ".agents/skills/git-pr-workflow/scripts/check-public-safety.ts";

export const FORBIDDEN_PATHS_RE = new RegExp(
  "(^data/|\\.db(-wal|-shm|-journal)?$|\\.rebuild\\.lock(-journal)?$|\\.rebuild-[^/]+\\.tmp(-wal|-shm|-journal)?$|\\.sqlite3?|cookie|(^|/)\\.DS_Store$|(^|/)\\.env($|\\.[^e])|(^|/)\\.dev\\.vars($|\\.)|(^|/)\\.wrangler/)",
);

export const SECRET_PATTERN_SOURCE =
  "(gh[opsu]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|BEGIN (OPENSSH|RSA|EC) PRIVATE KEY)";
export const SECRET_PATTERN_RE = new RegExp(SECRET_PATTERN_SOURCE);

export interface CliOptions {
  help: boolean;
  ci: boolean;
  baseRef: string | null;
}

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage:
  check-public-safety.sh [--ci [--base <ref>]]

Default mode verifies local git identity (edwardkcyu) and scans staged changes.
--ci mode skips local git identity checks and scans all tracked files plus an
optional diff range against --base <ref> (or origin/$GITHUB_BASE_REF / origin/main).`;

export function parseArgs(argv: readonly string[]): CliOptions {
  let help = false;
  let ci = false;
  let baseRef: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--ci") {
      ci = true;
    } else if (arg === "--base") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--base requires a git ref argument.");
      }
      baseRef = next;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg ?? ""}`);
    }
  }

  if (baseRef !== null && !ci) {
    throw new Error("--base can only be used with --ci.");
  }

  return { help, ci, baseRef };
}

export function findForbiddenPaths(paths: readonly string[]): string[] {
  return paths.filter((entry) => FORBIDDEN_PATHS_RE.test(entry));
}

export function hasSecretPattern(text: string): boolean {
  return SECRET_PATTERN_RE.test(text);
}

export function parseNullSeparatedPaths(raw: string): string[] {
  if (!raw) {
    return [];
  }
  return raw.split("\0").filter((entry) => entry.length > 0);
}

function runGit(args: readonly string[], cwd: string): GitResult {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function formatForbiddenError(label: string, matches: readonly string[]): string {
  return `ERROR: Forbidden private or runtime file ${label}:\n${matches.join("\n")}`;
}

function resolveCiBaseRef(
  explicitBaseRef: string | null,
  cwd: string,
): { ref: string | null; error?: string } {
  if (explicitBaseRef !== null) {
    const verify = runGit(["rev-parse", "--verify", "--quiet", explicitBaseRef], cwd);
    if (verify.exitCode !== 0) {
      return { ref: null, error: `ERROR: Invalid --base ref '${explicitBaseRef}'.` };
    }
    return { ref: explicitBaseRef };
  }

  const githubBaseRef = process.env.GITHUB_BASE_REF;
  if (githubBaseRef) {
    const candidate = `origin/${githubBaseRef}`;
    if (runGit(["rev-parse", "--verify", "--quiet", candidate], cwd).exitCode === 0) {
      return { ref: candidate };
    }
  }

  if (runGit(["rev-parse", "--verify", "--quiet", "origin/main"], cwd).exitCode === 0) {
    const headSha = runGit(["rev-parse", "HEAD"], cwd);
    const originMainSha = runGit(["rev-parse", "origin/main"], cwd);
    if (
      headSha.exitCode === 0 &&
      originMainSha.exitCode === 0 &&
      headSha.stdout.trim() !== originMainSha.stdout.trim()
    ) {
      return { ref: "origin/main" };
    }
  }

  return { ref: null };
}

export function runPublicSafetyCheck(
  options: CliOptions,
  cwd: string = process.cwd(),
): { exitCode: number; stdout: string; stderr: string } {
  if (options.ci) {
    const trackedRes = runGit(["ls-files", "-z"], cwd);
    if (trackedRes.exitCode !== 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `ERROR: git ls-files failed with exit code ${trackedRes.exitCode}.`,
      };
    }
    const trackedForbidden = findForbiddenPaths(parseNullSeparatedPaths(trackedRes.stdout));
    if (trackedForbidden.length > 0) {
      return {
        exitCode: 1,
        stdout: formatForbiddenError("tracked in repository", trackedForbidden),
        stderr: "",
      };
    }

    const grepRes = runGit(
      ["grep", "-E", "-I", SECRET_PATTERN_SOURCE, "--", `:(exclude)${SELF_PATH}`],
      cwd,
    );
    if (grepRes.exitCode === 0) {
      return {
        exitCode: 1,
        stdout: "ERROR: Tracked files contain a potential secret or private key!",
        stderr: "",
      };
    }
    if (grepRes.exitCode !== 1) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `ERROR: git grep failed with exit code ${grepRes.exitCode}.`,
      };
    }

    const baseResult = resolveCiBaseRef(options.baseRef, cwd);
    if (baseResult.error) {
      return { exitCode: 1, stdout: "", stderr: baseResult.error };
    }

    if (baseResult.ref !== null) {
      const range = `${baseResult.ref}...HEAD`;
      const diffNamesRes = runGit(["diff", "--name-only", "--diff-filter=d", "-z", range], cwd);
      if (diffNamesRes.exitCode !== 0) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `ERROR: git diff --name-only failed for ${range}.`,
        };
      }
      const diffForbidden = findForbiddenPaths(parseNullSeparatedPaths(diffNamesRes.stdout));
      if (diffForbidden.length > 0) {
        return {
          exitCode: 1,
          stdout: formatForbiddenError(`changed in ${range}`, diffForbidden),
          stderr: "",
        };
      }

      const diffContentRes = runGit(["diff", range, "--", `:(exclude)${SELF_PATH}`], cwd);
      if (diffContentRes.exitCode !== 0) {
        return { exitCode: 1, stdout: "", stderr: `ERROR: git diff failed for ${range}.` };
      }
      if (hasSecretPattern(diffContentRes.stdout)) {
        return {
          exitCode: 1,
          stdout: `ERROR: Diff ${range} contains a potential secret or private key!`,
          stderr: "",
        };
      }
    }

    return { exitCode: 0, stdout: "Public-repo safety check passed (CI mode).", stderr: "" };
  }

  const name = runGit(["config", "--local", "user.name"], cwd).stdout.trim();
  const email = runGit(["config", "--local", "user.email"], cwd).stdout.trim();
  if (name !== "edwardkcyu" || email !== "edwardkcyu@gmail.com") {
    return {
      exitCode: 1,
      stdout: [
        `ERROR: Local git identity must be 'edwardkcyu <edwardkcyu@gmail.com>', got '${name} <${email}>'.`,
        "Run ./.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh first.",
      ].join("\n"),
      stderr: "",
    };
  }

  const stagedNamesRes = runGit(["diff", "--cached", "--name-only", "--diff-filter=d", "-z"], cwd);
  if (stagedNamesRes.exitCode !== 0) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `ERROR: git diff --cached --name-only failed with exit code ${stagedNamesRes.exitCode}.`,
    };
  }
  const stagedFiles = parseNullSeparatedPaths(stagedNamesRes.stdout);
  if (stagedFiles.length === 0) {
    return { exitCode: 0, stdout: "No staged files to check.", stderr: "" };
  }

  const stagedForbidden = findForbiddenPaths(stagedFiles);
  if (stagedForbidden.length > 0) {
    return {
      exitCode: 1,
      stdout: formatForbiddenError("staged for public commit", stagedForbidden),
      stderr: "",
    };
  }

  const stagedDiffRes = runGit(["diff", "--cached", "--", `:(exclude)${SELF_PATH}`], cwd);
  if (stagedDiffRes.exitCode !== 0) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `ERROR: git diff --cached failed with exit code ${stagedDiffRes.exitCode}.`,
    };
  }
  if (hasSecretPattern(stagedDiffRes.stdout)) {
    return {
      exitCode: 1,
      stdout: "ERROR: Staged diff contains a potential secret or private key!",
      stderr: "",
    };
  }

  const globalEmailRes = runGit(["config", "--global", "user.email"], cwd);
  const globalEmail = globalEmailRes.exitCode === 0 ? globalEmailRes.stdout.trim() : "";
  if (
    globalEmail &&
    globalEmail.toLowerCase() !== "edwardkcyu@gmail.com" &&
    stagedDiffRes.stdout.toLowerCase().includes(globalEmail.toLowerCase())
  ) {
    return {
      exitCode: 1,
      stdout:
        "ERROR: Staged diff contains the machine's global git email (must use edwardkcyu@gmail.com only)!",
      stderr: "",
    };
  }

  return {
    exitCode: 0,
    stdout: "Public-repo safety check passed for edwardkcyu <edwardkcyu@gmail.com>.",
    stderr: "",
  };
}

if (import.meta.main) {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`ERROR: ${message}`);
    console.error(USAGE);
    process.exit(1);
  }

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const result = runPublicSafetyCheck(options, process.cwd());
  if (result.stdout) {
    console.log(result.stdout);
  }
  if (result.stderr) {
    console.error(result.stderr);
  }
  process.exit(result.exitCode);
}
