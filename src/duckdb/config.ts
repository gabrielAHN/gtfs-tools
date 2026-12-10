import os from "node:os";

const memoryLimitPattern = /^\d+(?:\.\d+)?\s*(?:B|KB|KIB|MB|MIB|GB|GIB|TB|TIB)$/i;
const cpuCount = Math.max(1, os.cpus().length);
const configuredThreads = Number.parseInt(process.env.GTFS_VIZ_DUCKDB_THREADS || "", 10);
const defaultThreads = Math.max(1, Math.min(2, cpuCount - 1));
const configuredMemoryLimit = process.env.GTFS_VIZ_DUCKDB_MEMORY_LIMIT?.trim();

export const duckDbThreads =
  Number.isFinite(configuredThreads) && configuredThreads > 0
    ? Math.min(configuredThreads, cpuCount)
    : defaultThreads;

// Set only from a valid GTFS_VIZ_DUCKDB_MEMORY_LIMIT. Otherwise there is no limit of ours: DuckDB's own
// default applies (80% of the RAM it detects, container limits included).
export const duckDbMemoryLimit: string | undefined =
  configuredMemoryLimit && memoryLimitPattern.test(configuredMemoryLimit) ? configuredMemoryLimit : undefined;

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

// DuckDB spills into GTFS_VIZ_DUCKDB_TEMP_DIRECTORY when it is set, else into `defaultTempDirectory`,
// else beside the database (`<dbPath>.tmp`).
export const buildDuckDbSessionSql = (dbPath?: string, defaultTempDirectory?: string) => {
  const configuredTempDirectory = process.env.GTFS_VIZ_DUCKDB_TEMP_DIRECTORY?.trim();
  const tempDirectory = configuredTempDirectory || defaultTempDirectory || (dbPath ? `${dbPath}.tmp` : undefined);
  return (
    [
      `SET threads = ${duckDbThreads}`,
      ...(duckDbMemoryLimit ? [`SET memory_limit = ${sqlString(duckDbMemoryLimit)}`] : []),
      "SET preserve_insertion_order = false",
      ...(tempDirectory ? [`SET temp_directory = ${sqlString(tempDirectory)}`] : []),
    ].join(";\n") + ";"
  );
};
