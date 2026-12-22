import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createExtensionClient } from "../gtfs/client.js";
import { buildDuckDbSessionSql } from "./config.js";
import {
  PINNED_GTFS_SOURCE,
  PINNED_GTFS_VERSION,
  PINNED_NO_REPOSITORY,
  checkPinnedGtfsDependencies,
  ensurePinnedGtfs,
  pinnedGtfsStartupArgs,
  type DuckDbEngine,
} from "./pinned-gtfs.js";

const duckdbBin = process.env.DUCKDB_BIN || "duckdb";

// Where gtfs comes from when nothing is recorded for a dataset: GTFS_EXTENSION_REPOSITORY, else the gtfs 1.1.0 build
// gtfs-tools pins ("release", see pinned-gtfs.ts).
export const configuredExtensionRepository = () => process.env.GTFS_EXTENSION_REPOSITORY || PINNED_GTFS_SOURCE;

// Repository precedence: the one recorded at import (<db>.extension.json), then
// GTFS_EXTENSION_REPOSITORY, then the pinned gtfs 1.1.0 build. "community" is the DuckDB community
// repository (signed; needs DuckDB v2.0.0).
export const getNativeExtensionRepository = async (dbPath: string): Promise<string> => {
  let stored: string | undefined;
  try {
    stored = JSON.parse(await readFile(`${dbPath}.extension.json`, "utf8")).repository;
    if (typeof stored !== "string") throw new Error("Invalid saved extension repository");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return stored ?? configuredExtensionRepository();
};

// The repository a client in the dashboard installs gtfs from: none for the pinned build, which every DuckDB process
// gtfs-tools starts has already loaded (the dashboard's LOAD gtfs is then a no-op).
export const clientExtensionRepository = (repository: string) =>
  repository === PINNED_GTFS_SOURCE ? undefined : repository;

// The DuckDB CLI's version and platform, asked once per process.
let engine: Promise<DuckDbEngine> | undefined;
const duckDbEngine = () => {
  engine ??= runDuckDbCommand([
    "-json",
    ":memory:",
    "-c",
    "SELECT version() AS version, (SELECT platform FROM pragma_platform()) AS platform",
  ]).then(({ stdout }) => {
    const [row] = lastJsonResult(stdout);
    if (typeof row?.version !== "string" || typeof row?.platform !== "string") {
      throw new Error(`The DuckDB CLI did not report its version and platform: ${stdout.trim().slice(0, 200)}`);
    }
    return { version: row.version, platform: row.platform };
  });
  engine.catch(() => {
    engine = undefined;
  });
  return engine;
};

// Before the first DuckDB process that loads the pinned build (which runs with -unsigned, so DuckDB checks no
// extension's signature there): load spatial, installing it if missing, in processes that check signatures, once
// per gtfs-tools process. A spatial that fails DuckDB's check stops here, every time, instead of loading unchecked.
let dependencies: Promise<void> | undefined;
const checkedDependencies = () => {
  dependencies ??= checkPinnedGtfsDependencies(async (sql) => {
    await runDuckDbCommand([":memory:", "-c", sql]);
  });
  dependencies.catch(() => {
    dependencies = undefined;
  });
  return dependencies;
};

// The repository in use and the startup args that load gtfs from it. Building the client validates the
// repository: "community" or an http(s) URL without credentials or query, installed with -cmd INSTALL.
const repositoryStartup = async (repository: string) => {
  if (repository === PINNED_GTFS_SOURCE) {
    // The DuckDB version and platform are checked, and the build downloaded, before spatial is installed.
    const file = await ensurePinnedGtfs(await duckDbEngine());
    await checkedDependencies();
    return { repository, args: pinnedGtfsStartupArgs(file) };
  }
  const args: string[] = [];
  const client = createExtensionClient({ query: async sql => { args.push("-cmd", sql); } }, { repository });
  await client.install();
  await client.load();
  return { repository, args };
};

const extensionStartup = async (dbPath: string) => repositoryStartup(await getNativeExtensionRepository(dbPath));

// The same startup for a run with no dataset, such as validation (no <db>.extension.json exists):
// GTFS_EXTENSION_REPOSITORY, then the pinned build.
export const defaultExtensionStartup = () => repositoryStartup(configuredExtensionRepository());

export const extensionStartupArgs = async (dbPath: string): Promise<string[]> =>
  (await extensionStartup(dbPath)).args;

const gtfsGuidance = (message: string, repository: string) => {
  if (/extension ['"]gtfs['"] failed[^\n]*origin is different/i.test(message)) {
    return 'gtfs is already installed from a different repository. Run duckdb -c "FORCE INSTALL gtfs FROM community" to switch to the community build, or set GTFS_EXTENSION_REPOSITORY to the original repository. FORCE INSTALL is never run automatically.';
  }
  if (repository === PINNED_GTFS_SOURCE) {
    return `gtfs-tools loads its pinned gtfs ${PINNED_GTFS_VERSION} build (checked by SHA-256, loaded with duckdb -unsigned); it needs a DuckDB v2.0.0 CLI (check duckdb --version). Set GTFS_EXTENSION_REPOSITORY=community to install the signed community build instead (a dataset imported with the pinned build keeps it until it is imported again). No fallback was attempted.`;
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
  /extension[^\n]*\bgtfs\b|\bgtfs\b[^\n]*extension|Failed to (?:load|install|download)[^\n]*\bgtfs\b/i;

// DuckDB's stderr as GTFS_EXTENSION_FAILURE reads it: the repositories an "origin is different" error names are
// removed, and quoted paths are cut to their file names, so a path under ~/.gtfs-viz-cli/extensions/gtfs-1.1.0 says
// nothing about which extension failed while the pinned file still reads as gtfs.duckdb_extension. A path holding
// a quote (a home such as O'Neil) can pair wrongly and stay whole, so runDuckDb classifies the pinned build's
// no-extension-repository errors before this.
export const extensionFailureText = (stderr: string) =>
  stderr
    .replace(/repository\s+(?:'[^'\n]*'|"[^"\n]*")/gi, "repository")
    .replace(/(['"])([^'"\n]*[\\/][^'"\n]*)\1/g, (_match, quote: string, value: string) => `${quote}${value.split(/[\\/]/).pop()}${quote}`);

// `repository` is the gtfs repository the startup args install from; without it, the configured default.
export const runDuckDb = async (args: string[], repository = configuredExtensionRepository()) => {
  try {
    return await runDuckDbCommand(args);
  } catch (error) {
    const processError = error as DuckDbProcessError;
    // A DuckDB stopped by a signal keeps its error (and signal) for the caller's hint. The install guidance
    // is chosen from DuckDB's own stderr, never from a message that can hold the DUCKDB_BIN path.
    const stderr = processError.stderr ?? "";
    if (processError.signal) throw error;
    // An INSTALL of another extension in a process that loads the pinned build fails on purpose (its repository
    // does not exist); DuckDB's message names that repository's path, so this is decided before the gtfs check.
    if (repository === PINNED_GTFS_SOURCE && stderr.includes(PINNED_NO_REPOSITORY) && !/extension ['"]gtfs['"]/i.test(stderr)) {
      processError.message = `${processError.message.trim()}. With the pinned gtfs build, DuckDB runs with -unsigned, which checks no extension's signature, so it installs no extension (FORCE INSTALL fails too): LOAD an installed extension instead, and install one with its signature checked with duckdb -c "INSTALL <name>".`;
      throw error;
    }
    if (GTFS_EXTENSION_FAILURE.test(extensionFailureText(stderr))) {
      throw new Error(`gtfs execution failed: ${processError.message}. ${gtfsGuidance(processError.message, repository)}`, { cause: error });
    }
    throw error;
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
  // The client only runs PRAGMA gtfs_refresh; executeRows loads gtfs from the dataset's repository.
  const client = createExtensionClient({ query: sql => executeRows(dbPath, sql) }, { repository: clientExtensionRepository(repository) });
  await client.refresh();
  return true;
};
