import { importSql, addGeomColumnsSql } from "../gtfs/ingestion.js";
import { PINNED_GTFS_SOURCE } from "./pinned-gtfs.js";
import { getNativeExtensionRepository } from "./runner.js";
export type ImportOptions = { databasePath: string; directory: string };
export async function buildImportSteps(opts: ImportOptions): Promise<string[]> {
  // The pinned gtfs build runs DuckDB with -unsigned, where an INSTALL would download spatial without DuckDB's
  // signature check; the runner has installed and checked spatial in a signed process, so there it is only loaded.
  const repository = await getNativeExtensionRepository(opts.databasePath);
  return [
    repository === PINNED_GTFS_SOURCE ? "LOAD spatial;" : "INSTALL spatial; LOAD spatial;",
    importSql(opts.directory),
    "LOAD spatial;\n" + addGeomColumnsSql(),
  ];
}
export async function buildImportSql(opts: ImportOptions): Promise<string> {
  return (await buildImportSteps(opts)).join("\n");
}
