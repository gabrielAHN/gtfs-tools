import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createExtensionClient } from "../gtfs/client.js";
import { buildDuckDbSessionSql } from "./config.js";

const duckdbBin = process.env.DUCKDB_BIN || "duckdb";

// Repository precedence: the one recorded at import (<db>.extension.json), then
// GTFS_EXTENSION_REPOSITORY, then the DuckDB community repository (signed; needs DuckDB v2.0.0).
export const getNativeExtensionRepository = async (dbPath: string): Promise<string> => {
  let stored: string | undefined;
  try {
    stored = JSON.parse(await readFile(`${dbPath}.extension.json`, "utf8")).repository;
    if (typeof stored !== "string") throw new Error("Invalid saved extension repository");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return stored ?? (process.env.GTFS_EXTENSION_REPOSITORY || "community");
};

// The repository in use and the -cmd startup args that install and load gtfs from it. Building the
// client validates the repository: "community" or an http(s) URL without credentials or query.
const repositoryStartup = async (repository: string) => {
  const args: string[] = [];
  const client = createExtensionClient({ query: async sql => { args.push("-cmd", sql); } }, { repository });
  await client.install();
  await client.load();
  return { repository, args };
};

const extensionStartup = async (dbPath: string) => repositoryStartup(await getNativeExtensionRepository(dbPath));

// The same startup for a run with no dataset, such as validation (no <db>.extension.json exists):
// GTFS_EXTENSION_REPOSITORY, then community.
export const defaultExtensionStartup = () => repositoryStartup(process.env.GTFS_EXTENSION_REPOSITORY || "community");

export const extensionStartupArgs = async (dbPath: string): Promise<string[]> =>
  (await extensionStartup(dbPath)).args;

const gtfsGuidance = (message: string, repository: string) => {
  if (/origin is different/i.test(message)) {
    return 'gtfs is already installed from a different repository. Run duckdb -c "FORCE INSTALL gtfs FROM community" to switch to the community build, or set GTFS_EXTENSION_REPOSITORY to the original repository. FORCE INSTALL is never run automatically.';
  }
  if (repository === "community") {
    return "gtfs installs from the DuckDB community repository unless GTFS_EXTENSION_REPOSITORY selects another repository; community builds need a DuckDB v2.0.0 CLI (check duckdb --version). No fallback was attempted.";
  }
  return `gtfs installs from ${repository} (recorded for this dataset or set by GTFS_EXTENSION_REPOSITORY). Check that the repository is reachable and has a gtfs artifact for this DuckDB version and platform (check duckdb --version). No fallback was attempted.`;
};

const duckDbErrorPattern =
  /(^|\n)(Binder|Catalog|Conversion|HTTP|IO|Invalid Input|Parser|Permission|Transaction) Error:|(^|\n)Error:|Failed to /;

// DuckDB 2.0 switches to "agent mode" output when AI_AGENT is set and stdout is not a TTY.
const childEnvironment = () => {
  const env = { ...process.env };
  delete env.AI_AGENT;
  return env;
};

// Processes started by runProcess that have not exited yet (such as a DuckDB download).
const runningChildren = new Set<ChildProcess>();

// Kills every process started by runProcess that is still running, so a signal handler can stop a
// DuckDB download before the CLI dies. SIGKILL, because DuckDB may not stop promptly on SIGINT/SIGTERM.
export const killRunningChildren = () => {
  for (const child of runningChildren) child.kill("SIGKILL");
  runningChildren.clear();
};

export const runProcess = (command: string, args: string[], options: { cwd?: string } = {}) =>
  new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: childEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    runningChildren.add(child);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on("data", (chunk) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (error) => {
      runningChildren.delete(child);
      reject(error);
    });
    child.on("close", (code, signal) => {
      runningChildren.delete(child);
      const stdoutText = Buffer.concat(stdout).toString("utf8");
      const stderrText = Buffer.concat(stderr).toString("utf8");
      if (code === 0) {
        resolve({ stdout: stdoutText, stderr: stderrText });
      } else {
        // Keep both streams: callers such as the S3 download inspect stdout of a failed run. A process
        // stopped by a signal (such as the system's SIGKILL when memory runs out) has no exit code.
        const status = signal ? `was stopped by ${signal}` : `exited with ${code}`;
        reject(
          Object.assign(new Error(stderrText || stdoutText || `${command} ${status}`), {
            stdout: stdoutText,
            stderr: stderrText,
            signal,
          }),
        );
      }
    });
  });

export type DuckDbProcessError = Error & { stdout?: string; stderr?: string; signal?: NodeJS.Signals | null };

// Runs the DuckDB CLI without gtfs extension guidance (used for downloads, which need no extension).
export const runDuckDbCommand = async (args: string[]) => {
  try {
    const result = await runProcess(duckdbBin, args);
    if (duckDbErrorPattern.test(result.stderr)) {
      throw Object.assign(new Error(result.stderr.trim()), result);
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "DuckDB CLI not found. Install DuckDB or set DUCKDB_BIN to the duckdb executable.",
      );
    }
    throw error;
  }
};

// An error installing or loading the gtfs extension, as opposed to an error in SQL that names a gtfs table or
// function (such as a Catalog Error for gtfs_validation_notices), which needs no install guidance. DuckDB's
// "Failed to load 'gtfs', The file was built specifically for DuckDB version ..." names no extension.
const GTFS_EXTENSION_FAILURE =
  /extension[^\n]*\bgtfs\b|\bgtfs\b[^\n]*extension|origin is different|Failed to (?:load|install|download)[^\n]*\bgtfs\b/i;

// `repository` is the gtfs repository the startup args install from; without it, the configured default.
export const runDuckDb = async (args: string[], repository = process.env.GTFS_EXTENSION_REPOSITORY || "community") => {
  try {
    return await runDuckDbCommand(args);
  } catch (error) {
    const processError = error as DuckDbProcessError;
    // A DuckDB stopped by a signal keeps its error (and signal) for the caller's hint. The install guidance
    // is chosen from DuckDB's own stderr, never from a message that can hold the DUCKDB_BIN path.
    if (processError.signal || !GTFS_EXTENSION_FAILURE.test(processError.stderr ?? "")) throw error;
    throw new Error(`gtfs execution failed: ${processError.message}. ${gtfsGuidance(processError.message, repository)}`, { cause: error });
  }
};

// DuckDB's -json mode prints one JSON array per statement that returns rows (`[]` for none) and nothing for SET or
// CREATE. SQL with several statements, such as `PRAGMA gtfs_validate(...); SELECT * FROM gtfs_validation_notices`,
// gives the rows of the last statement that returns rows.
export const lastJsonResult = (stdout: string): Record<string, unknown>[] => {
  const text = stdout.trim();
  if (!text) return [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = 0;
  let last = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      if (depth === 0) start = index;
      depth++;
    } else if (char === "]" || char === "}") {
      depth--;
      if (depth === 0) last = text.slice(start, index + 1);
    }
  }
  // Output that is not a sequence of complete JSON values keeps JSON.parse's own error.
  return JSON.parse(depth === 0 && last ? last : text) as Record<string, unknown>[];
};

export const queryRows = async (dbPath: string, sql: string) => {
  const configuredSql = `${buildDuckDbSessionSql(dbPath)}\n${sql}`;
  const { repository, args } = await extensionStartup(dbPath);
  const { stdout } = await runDuckDb(["-bail", "-readonly", "-json", ...args, dbPath, "-c", configuredSql], repository);
  return lastJsonResult(stdout);
};

export const executeRows = async (dbPath: string, sql: string) => {
  const configuredSql = `${buildDuckDbSessionSql(dbPath)}\n${sql}`;
  const { repository, args } = await extensionStartup(dbPath);
  const { stdout } = await runDuckDb(["-bail", "-json", ...args, dbPath, "-c", configuredSql], repository);
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    return JSON.parse(trimmed) as Record<string, unknown>[];
  } catch {
    return [];
  }
};

export const executeSqlFile = async (dbPath: string, _sqlPath: string, importSteps?: string[]) => {
  const repository = await getNativeExtensionRepository(dbPath);
  if (!importSteps) throw new Error("Downloaded import requires explicit prepare/import/init stages");
  for (const step of importSteps) await executeRows(dbPath, step);
  await writeFile(`${dbPath}.extension.json`, JSON.stringify({ repository }));
};

export const refreshDownloadedDataset = async (dbPath: string): Promise<boolean> => {
  const repository = await getNativeExtensionRepository(dbPath);
  const client = createExtensionClient({ query: sql => executeRows(dbPath, sql) }, { repository });
  await client.refresh();
  return true;
};
