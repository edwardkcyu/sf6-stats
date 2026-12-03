import { createInterface } from "node:readline/promises";
import {
  ArchiveMatchSchema,
  CONTROL_TYPES,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  RANKED_CONTROL_TYPES,
  RANK_CODE,
  normalizeCharacterSlug,
  resolveMasterRankCode,
  resolvePhaseForTimestamp,
  type ArchiveMatch,
  type ControlType,
  type MatchResult,
  type PhaseDefinition,
  type PlayerSide,
  type RankedControlType,
} from "@sf6-stats/shared";
import { DEFAULT_PHASES_CONFIG_PATH, loadPhaseDefinitions } from "../db";
import { ingestArchiveMatches } from "../ingest/pipeline";

/** Structured input for building a manual `ArchiveMatch` record via `sf6 log`. */
export interface ManualLogInput {
  result: string | MatchResult;
  oppChar: string;
  oppCfnId: number;
  oppName?: string;
  oppControl?: ControlType;
  oppMr?: number | null;
  oppLp?: number | null;
  oppRankCode?: number | null;
  myMr?: number | null;
  myLp?: number | null;
  myRankCode?: number | null;
  myCfnId?: number;
  myChar?: string;
  myControl?: RankedControlType;
  mySide?: PlayerSide | null;
  rounds?: string;
  roundsWon?: number;
  roundsLost?: number;
  roundFinishes?: string | string[] | null;
  playedAt?: number | string;
  phaseId?: number;
  replayId?: string;
}

function parseMatchResult(raw: string | MatchResult): MatchResult {
  if (raw === 0 || raw === 1 || raw === 2) {
    return raw;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "win" || normalized === "w" || normalized === "1") {
    return MATCH_RESULT.WIN;
  }
  if (normalized === "loss" || normalized === "l" || normalized === "0") {
    return MATCH_RESULT.LOSS;
  }
  if (normalized === "draw" || normalized === "d" || normalized === "2") {
    return MATCH_RESULT.DRAW;
  }
  throw new Error(`Invalid match result "${raw}". Expected win, loss, or draw.`);
}

function parseCharacterInput(raw: string, label: string): string {
  const canonical = normalizeCharacterSlug(raw);
  if (canonical !== null) {
    return canonical;
  }
  const sanitized = raw.trim().toLowerCase();
  if (/^[a-z0-9_-]+$/.test(sanitized)) {
    return sanitized;
  }
  throw new Error(`Invalid ${label} character slug: "${raw}"`);
}

function parsePlayedAt(raw: number | string | undefined): number {
  if (raw === undefined) {
    return Math.floor(Date.now() / 1000);
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0) {
      throw new Error(`playedAt must be a non-negative Unix timestamp in seconds, got ${raw}`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    throw new Error(`Invalid playedAt timestamp or ISO date: "${raw}"`);
  }
  return Math.floor(parsedMs / 1000);
}

function parseRounds(
  result: MatchResult,
  roundsStr?: string,
  explicitWon?: number,
  explicitLost?: number,
): { roundsWon: number; roundsLost: number } {
  if (explicitWon !== undefined || explicitLost !== undefined) {
    const won = explicitWon ?? (result === MATCH_RESULT.WIN ? 2 : 0);
    const lost = explicitLost ?? (result === MATCH_RESULT.LOSS ? 2 : 0);
    return { roundsWon: won, roundsLost: lost };
  }

  if (roundsStr !== undefined) {
    const match = /^(\d+)-(\d+)$/.exec(roundsStr.trim());
    if (match === null) {
      throw new Error(`Invalid --rounds format "${roundsStr}". Expected e.g. "2-1".`);
    }
    return {
      roundsWon: Number(match[1]),
      roundsLost: Number(match[2]),
    };
  }

  if (result === MATCH_RESULT.WIN) {
    return { roundsWon: 2, roundsLost: 0 };
  }
  if (result === MATCH_RESULT.LOSS) {
    return { roundsWon: 0, roundsLost: 2 };
  }
  return { roundsWon: 0, roundsLost: 0 };
}

function parseRoundFinishes(raw: string | string[] | null | undefined): string[] | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const tokens = Array.isArray(raw)
    ? raw.map((t) => t.trim()).filter((t) => t.length > 0)
    : raw
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
  return tokens.length > 0 ? tokens : null;
}

/**
 * Validates and constructs a canonical `ArchiveMatch` from manual CLI input with
 * `raw_source: "manual-cli"` and zero private/notes fields.
 */
export function buildManualArchiveMatch(
  input: ManualLogInput,
  phases: readonly PhaseDefinition[],
): ArchiveMatch {
  const result = parseMatchResult(input.result);
  const myCfnId = input.myCfnId ?? DEFAULT_CFN_ID;
  const myCharId = parseCharacterInput(input.myChar ?? DEFAULT_MAIN_CHAR, "my");
  const oppCharId = parseCharacterInput(input.oppChar, "opponent");
  const myControlType: RankedControlType = input.myControl ?? "classic";
  const oppControlType: ControlType = input.oppControl ?? "classic";
  const mySide = input.mySide ?? null;

  if (!Number.isInteger(input.oppCfnId) || input.oppCfnId <= 0) {
    throw new Error(`Invalid opponent CFN ID: ${input.oppCfnId}`);
  }
  if (input.oppCfnId === myCfnId) {
    throw new Error("Opponent CFN ID must differ from your own CFN ID");
  }

  const playedAt = parsePlayedAt(input.playedAt);
  const resolvedPhase = resolvePhaseForTimestamp(phases, playedAt);
  let phaseId = input.phaseId;
  if (phaseId !== undefined) {
    if (resolvedPhase !== null && resolvedPhase.phaseId !== phaseId) {
      throw new Error(
        `Phase override (${phaseId}) conflicts with ${resolvedPhase.name} (${resolvedPhase.phaseId}) for timestamp ${playedAt}`,
      );
    }
  } else {
    if (resolvedPhase === null) {
      throw new Error(
        `Timestamp ${playedAt} does not fall within any configured phase; pass --phase explicitly`,
      );
    }
    phaseId = resolvedPhase.phaseId;
  }

  const hasMr = input.myMr !== undefined && input.myMr !== null;
  const hasLp = input.myLp !== undefined && input.myLp !== null;
  if (!hasMr && !hasLp) {
    throw new Error("Provide either --mr <value> (Master League) or --lp <value> (Rookie-Diamond)");
  }

  const ratingType = hasMr ? "MR" : "LP";
  const myMrReported = hasMr ? input.myMr! : null;
  const myLpReported = hasMr ? (input.myLp ?? null) : input.myLp!;
  const myRankCode = hasMr
    ? (input.myRankCode ?? resolveMasterRankCode(input.myMr!))
    : (input.myRankCode ?? RANK_CODE.UNRANKED);

  const oppMr = input.oppMr ?? null;
  const oppLp = input.oppLp ?? null;
  const oppRankCode =
    input.oppRankCode ?? (oppMr !== null && oppMr > 0 ? resolveMasterRankCode(oppMr) : null);

  const { roundsWon, roundsLost } = parseRounds(
    result,
    input.rounds,
    input.roundsWon,
    input.roundsLost,
  );
  const roundFinishes = parseRoundFinishes(input.roundFinishes);
  const replayId =
    input.replayId?.trim() ||
    `MANUAL_${playedAt}_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const oppName = input.oppName?.trim() || `CFN_${input.oppCfnId}`;

  return ArchiveMatchSchema.parse({
    v: 1,
    replay_id: replayId,
    played_at: playedAt,
    phase_id: phaseId,
    my_cfn_id: myCfnId,
    my_char_id: myCharId,
    my_control_type: myControlType,
    my_side: mySide,
    result,
    rounds_won: roundsWon,
    rounds_lost: roundsLost,
    round_finishes: roundFinishes,
    rating_type: ratingType,
    my_mr_reported: myMrReported,
    my_lp_reported: myLpReported,
    my_rank_code: myRankCode,
    opp_cfn_id: input.oppCfnId,
    opp_name: oppName,
    opp_char_id: oppCharId,
    opp_control_type: oppControlType,
    opp_mr: oppMr,
    opp_lp: oppLp,
    opp_rank_code: oppRankCode,
    raw_source: "manual-cli",
    ingested_at: Math.floor(Date.now() / 1000),
  });
}

/** Interactive prompt helper for `sf6 log` when flags are omitted or `--interactive` is passed. */
export async function promptManualLogInput(
  defaults: Partial<ManualLogInput> = {},
  promptFn?: (question: string) => Promise<string>,
): Promise<ManualLogInput> {
  const rl = promptFn ? null : createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (label: string, fallback?: string): Promise<string> => {
    const suffix = fallback !== undefined ? ` [${fallback}]` : "";
    const answer = promptFn
      ? await promptFn(`${label}${suffix}: `)
      : await rl!.question(`${label}${suffix}: `);
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : (fallback ?? "");
  };

  try {
    const result = await ask(
      "Result (win/loss/draw)",
      defaults.result !== undefined ? String(defaults.result) : "win",
    );
    const oppChar = await ask("Opponent character (e.g. ken, akuma)", defaults.oppChar ?? "");
    const oppCfnRaw = await ask(
      "Opponent CFN ID",
      defaults.oppCfnId !== undefined ? String(defaults.oppCfnId) : "",
    );
    const oppCfnId = Number(oppCfnRaw);
    if (!Number.isInteger(oppCfnId) || oppCfnId <= 0) {
      throw new Error(`Invalid opponent CFN ID: "${oppCfnRaw}"`);
    }

    const oppName = await ask("Opponent name (optional)", defaults.oppName ?? `CFN_${oppCfnId}`);
    const oppControlRaw = await ask(
      "Opponent control (classic/modern)",
      defaults.oppControl ?? "classic",
    );
    if (!(CONTROL_TYPES as readonly string[]).includes(oppControlRaw)) {
      throw new Error(`Invalid opponent control type: "${oppControlRaw}"`);
    }
    const oppControl = oppControlRaw as ControlType;

    const myMrRaw = await ask(
      "Your MR (leave blank for LP match)",
      defaults.myMr !== undefined && defaults.myMr !== null ? String(defaults.myMr) : "",
    );
    let myMr: number | null = null;
    let myLp: number | null = null;
    if (myMrRaw.length > 0) {
      myMr = Number(myMrRaw);
    } else {
      const myLpRaw = await ask(
        "Your LP",
        defaults.myLp !== undefined && defaults.myLp !== null ? String(defaults.myLp) : "",
      );
      if (myLpRaw.length === 0) {
        throw new Error("Either MR or LP is required");
      }
      myLp = Number(myLpRaw);
    }

    const oppMrRaw = await ask(
      "Opponent MR (optional)",
      defaults.oppMr !== undefined && defaults.oppMr !== null ? String(defaults.oppMr) : "",
    );
    const oppMr = oppMrRaw.length > 0 ? Number(oppMrRaw) : null;

    const rounds = await ask("Rounds score (e.g. 2-1)", defaults.rounds ?? undefined);
    const sideRaw = await ask(
      "Your side (1 or 2, optional)",
      defaults.mySide !== undefined && defaults.mySide !== null ? String(defaults.mySide) : "",
    );
    const mySide = sideRaw === "1" ? 1 : sideRaw === "2" ? 2 : null;

    return {
      ...defaults,
      result,
      oppChar,
      oppCfnId,
      oppName,
      oppControl,
      myMr,
      myLp,
      oppMr,
      ...(rounds.length > 0 ? { rounds } : {}),
      mySide,
    };
  } finally {
    rl?.close();
  }
}

/** Optional dependencies for testing `runLogCommand`. */
export interface LogCommandDeps {
  promptFn?: (question: string) => Promise<string>;
  isInteractiveTty?: boolean;
}

function parseIntFlag(value: string | undefined, flag: string): number {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid integer for ${flag}: ${value}`);
  }
  return parsed;
}

function parseStringFlag(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return value;
}

/**
 * CLI handler for `bun run sf6 log` — logs a single ranked match via flags or interactive prompts.
 */
export async function runLogCommand(
  args: readonly string[],
  deps: LogCommandDeps = {},
): Promise<number> {
  const partial: Partial<ManualLogInput> = {};
  let interactive = false;
  let hasMatchFlags = false;
  let dbPath: string | undefined;
  let archiveDir: string | undefined;
  let phasesConfigPath: string | undefined;
  let notesPath: string | undefined;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      switch (flag) {
        case "--interactive":
        case "-i":
          interactive = true;
          break;
        case "--result":
          partial.result = parseStringFlag(value, flag);
          hasMatchFlags = true;
          i += 1;
          break;
        case "--opp-char":
          partial.oppChar = parseStringFlag(value, flag);
          hasMatchFlags = true;
          i += 1;
          break;
        case "--opp-cfn":
          partial.oppCfnId = parseIntFlag(value, flag);
          hasMatchFlags = true;
          i += 1;
          break;
        case "--opp-name":
          partial.oppName = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--opp-control": {
          const ctrl = parseStringFlag(value, flag).toLowerCase();
          if (!(CONTROL_TYPES as readonly string[]).includes(ctrl)) {
            throw new Error(`Invalid --opp-control: ${ctrl}`);
          }
          partial.oppControl = ctrl as ControlType;
          i += 1;
          break;
        }
        case "--opp-mr":
          partial.oppMr = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--opp-lp":
          partial.oppLp = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--opp-rank":
          partial.oppRankCode = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--mr":
          partial.myMr = parseIntFlag(value, flag);
          hasMatchFlags = true;
          i += 1;
          break;
        case "--lp":
          partial.myLp = parseIntFlag(value, flag);
          hasMatchFlags = true;
          i += 1;
          break;
        case "--rank":
          partial.myRankCode = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--char":
          partial.myChar = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--control": {
          const ctrl = parseStringFlag(value, flag).toLowerCase();
          if (!(RANKED_CONTROL_TYPES as readonly string[]).includes(ctrl)) {
            throw new Error(`Invalid --control: ${ctrl}`);
          }
          partial.myControl = ctrl as RankedControlType;
          i += 1;
          break;
        }
        case "--side": {
          const side = parseIntFlag(value, flag);
          if (side !== 1 && side !== 2) {
            throw new Error(`Invalid --side: ${side} (expected 1 or 2)`);
          }
          partial.mySide = side;
          i += 1;
          break;
        }
        case "--rounds":
          partial.rounds = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--rounds-won":
          partial.roundsWon = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--rounds-lost":
          partial.roundsLost = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--finishes":
          partial.roundFinishes = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--played-at":
          partial.playedAt = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--phase":
          partial.phaseId = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--replay-id":
          partial.replayId = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--my-cfn":
          partial.myCfnId = parseIntFlag(value, flag);
          i += 1;
          break;
        case "--db":
          dbPath = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--archive":
          archiveDir = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--phases":
          phasesConfigPath = parseStringFlag(value, flag);
          i += 1;
          break;
        case "--notes":
          notesPath = parseStringFlag(value, flag);
          i += 1;
          break;
        default:
          throw new Error(`Unknown flag for log: ${flag}`);
      }
    }

    const isTty = deps.isInteractiveTty ?? Boolean(process.stdin.isTTY);
    let finalInput: ManualLogInput;
    if (interactive || (!hasMatchFlags && isTty)) {
      finalInput = await promptManualLogInput(partial, deps.promptFn);
    } else {
      if (
        partial.result === undefined ||
        partial.oppChar === undefined ||
        partial.oppCfnId === undefined
      ) {
        throw new Error(
          "Missing required flags: --result <win|loss|draw> --opp-char <slug> --opp-cfn <id> --mr <n> (or --lp <n>). Pass --interactive for prompts.",
        );
      }
      finalInput = partial as ManualLogInput;
    }

    const phases = await loadPhaseDefinitions(phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH);
    const match = buildManualArchiveMatch(finalInput, phases);
    const ingestResult = await ingestArchiveMatches([match], {
      dbPath,
      archiveDir,
      phasesConfigPath,
      phases,
      notesPath,
    });

    const outcomeLabel =
      match.result === MATCH_RESULT.WIN
        ? "WIN"
        : match.result === MATCH_RESULT.LOSS
          ? "LOSS"
          : "DRAW";
    const ratingLabel =
      match.rating_type === "MR" ? `${match.my_mr_reported} MR` : `${match.my_lp_reported} LP`;

    console.log(
      [
        `Logged ${match.replay_id} (${outcomeLabel} ${match.rounds_won}-${match.rounds_lost} vs ${match.opp_name} [${match.opp_char_id}/${match.opp_control_type}], ${ratingLabel})`,
        `Inserted: ${ingestResult.insertedCount} | Duplicate: ${ingestResult.duplicateCount} | Archived: ${ingestResult.archivedCount}`,
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
