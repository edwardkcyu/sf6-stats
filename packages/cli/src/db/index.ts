export {
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  applyPragmas,
  getIndexNames,
  getKnownReplayIds,
  getTableNames,
  hasReplayId,
  loadPhaseDefinitions,
  openDatabase,
  seedPhases,
  type OpenDatabaseOptions,
} from "./client";

export {
  DEFAULT_ARCHIVE_DIR,
  appendMatchesToArchive,
  getPhaseArchiveFilename,
  getPhaseArchivePath,
  listArchiveFiles,
  readArchiveMatches,
  readArchiveReplayIds,
  streamArchiveDirectory,
  streamArchiveFile,
  type AppendArchiveOptions,
  type AppendArchiveResult,
  type StreamArchiveOptions,
} from "./archive";

export {
  DEFAULT_PRIVATE_NOTES_PATH,
  applyPrivateNotesToDatabase,
  createEmptyPrivateNotes,
  loadPrivateNotes,
  type ApplyPrivateNotesResult,
} from "./notes";
