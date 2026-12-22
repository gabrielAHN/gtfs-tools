import * as fsPromises from "node:fs/promises";
import { mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Args } from "../args.js";
import { buildDuckDbSessionSql, duckDbMemoryLimit, duckDbThreads } from "../duckdb/config.js";
import { defaultExtensionStartup, runDuckDb, runDuckDbCommand } from "../duckdb/runner.js";
import type { DuckDbProcessError } from "../duckdb/runner.js";
import { PINNED_GTFS_SOURCE, PINNED_GTFS_VERSION } from "../duckdb/pinned-gtfs.js";
import { EntryTooLargeError, extractZipEntry, listZipEntries, validateFeed } from "../feed/zip.js";
import { safeTerminalText } from "../output/safe-text.js";
import { cleanupOnSignal, downloadFeed } from "../remote/download.js";
import type { RemoteFeedSource, SignalCleanup } from "../remote/download.js";
import { parseFeedSource, redactSource, sourceLabel } from "../remote/source.js";
import type { FeedSource } from "../remote/source.js";
import { downloadsDir } from "../session/metadata.js";
import {
  VALIDATED_FILES,
  buildReport,
  parseRules,
  parseStatements,
  parseValidationOutput,
  renderCsv,
  renderRulesCsv,
  renderRulesTable,
  renderTable,
  sortRules,
} from "./report.js";
import type { Rule, Severity, Statement, SummaryRow, ValidationResult } from "./report.js";
import { VALIDATE_RULES_USAGE, VALIDATE_USAGE } from "./usage.js";

// Exit codes: no ERROR notice, at least one ERROR notice, validation could not run.
export const EXIT_PASSED = 0;
export const EXIT_ERRORS = 1;
export const EXIT_FAILED = 2;

const FORMATS = ["table", "json", "csv"] as const;
type Format = (typeof FORMATS)[number];

class UsageError extends Error {}

// A validation of `feed`, or with --rules the list of the notice codes validate can report.
type Options = { rules: false; feed: string; format: Format; date: string } | { rules: true; format: Format };

// What a validation needs: the date, and whether to fetch every notice (json and csv) or only the summary (table).
type Run = { date: string; notices: boolean };

// Control characters (a line break, an escape) are refused in a directory path, which reaches the SQL.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

// DuckDB reads a path holding *, ? or [ as a file pattern, which can match another directory's files
// instead of this one's.
const GLOB_CHARACTER = /[*?[]/;

const today = () => {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

const parseOptions = (args: Args): Options => {
  for (const flag of Object.keys(args.flags)) {
    if (flag !== "date" && flag !== "format" && flag !== "rules") {
      throw new UsageError(`validate does not take --${flag}: it prints a report (--format table, json or csv).`);
    }
  }
  const format = args.flags.format ?? "table";
  if (typeof format !== "string" || !(FORMATS as readonly string[]).includes(format)) {
    throw new UsageError("Use --format table, --format json or --format csv.");
  }
  if (args.flags.rules !== undefined) {
    // `--rules feed.zip` parses as --rules with the value feed.zip.
    if (args.flags.rules !== true || args.positionals.length > 0 || args.flags.date !== undefined) {
      throw new UsageError(`validate --rules lists the notice codes and takes no feed and no --date. Usage: ${VALIDATE_RULES_USAGE}`);
    }
    return { rules: true, format: format as Format };
  }
  if (args.positionals.length !== 1) {
    throw new UsageError(`Usage: ${VALIDATE_USAGE} [--date YYYY-MM-DD] [--format table|json|csv], or ${VALIDATE_RULES_USAGE}`);
  }
  const date = args.flags.date === undefined ? today() : args.flags.date;
  if (typeof date !== "string" || !isCalendarDate(date)) {
    throw new UsageError("Use --date YYYY-MM-DD with a real calendar date, such as --date 2026-06-01.");
  }
  return { rules: false, feed: args.positionals[0], format: format as Format, date };
};

// YYYY-MM-DD naming a day that exists (no 2026-02-30, no month 13, no year 0).
const isCalendarDate = (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year);
  return year > 0 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

// What DuckDB says when the loaded gtfs extension predates the validation functions: 1.0.x has none of
// gtfs_validate_sql, gtfs_validation_rules and PRAGMA gtfs_validate.
const MISSING_FUNCTION = /(?:Table|Pragma) Function with name (gtfs_validate(?:_sql)?|gtfs_validation_rules) does not exist/;

const tooOldExtension = (repository: string, name: string, cause: unknown) =>
  new Error(
    repository === "community"
      ? `The loaded gtfs extension has no ${name} function: validation needs the gtfs extension 1.1.0 or later. Unset GTFS_EXTENSION_REPOSITORY to use the gtfs 1.1.0 build gtfs-tools pins (a dataset imported with the community build keeps it until it is imported again). Once the DuckDB community repository serves gtfs 1.1.0, duckdb -c "UPDATE EXTENSIONS (gtfs)" updates the community build. UPDATE EXTENSIONS and FORCE INSTALL are never run automatically.`
      : repository === PINNED_GTFS_SOURCE
        ? `The loaded gtfs extension has no ${name} function, although gtfs-tools pins gtfs ${PINNED_GTFS_VERSION}, which has it. Check that DUCKDB_BIN does not load another gtfs build.`
        : `The loaded gtfs extension has no ${name} function: validation needs the gtfs extension 1.1.0 or later. gtfs installs from ${repository} (GTFS_EXTENSION_REPOSITORY): install gtfs 1.1.0 or later from it. UPDATE EXTENSIONS and FORCE INSTALL are never run automatically.`,
    { cause },
  );

// DuckDB's errors when a statement needs more memory than memory_limit, or more spill than the disk or
// max_temp_directory_size allows.
const MEMORY_ERROR = /Out of Memory Error|max_temp_directory_size|failed to offload|could not allocate|No space left on device/i;

const runSettings = () =>
  `${duckDbMemoryLimit ? `memory_limit ${duckDbMemoryLimit}` : "DuckDB's default memory limit (80% of RAM)"} and ${duckDbThreads} thread${duckDbThreads === 1 ? "" : "s"}`;

// Fewer threads use less memory; with one thread already, there is nothing to suggest. With no limit set,
// DuckDB already has 80% of the RAM, so asking for more (such as 8GB) could lower it: the advice is fewer
// threads and more spill space. Only an explicit limit is worth raising.
const memoryHint = () => {
  const threads = duckDbThreads === 1 ? "" : "set GTFS_VIZ_DUCKDB_THREADS (such as 1) to use less, ";
  const spill = "set GTFS_VIZ_DUCKDB_TEMP_DIRECTORY to spill to a disk with more free space (DuckDB's spill can need a few GiB of free disk for very large feeds).";
  return duckDbMemoryLimit
    ? `DuckDB ran out of memory or temporary disk space with ${runSettings()}: raise GTFS_VIZ_DUCKDB_MEMORY_LIMIT above ${duckDbMemoryLimit} to give it more memory, ${threads}or ${spill}`
    : `DuckDB ran out of memory or temporary disk space with ${runSettings()}: it already has most of the RAM, so ${threads ? `${threads}or ` : ""}${spill}`;
};

// SIGKILL is how the system (or a memory guard) stops a process that takes too much memory. DuckDB can use
// somewhat more than memory_limit, so a lower limit, which makes it spill sooner, is what helps then. Any
// other signal is a crash (such as SIGABRT or SIGSEGV), which memory settings do not explain.
const signalHint = (signal: string) =>
  signal === "SIGKILL"
    ? `DuckDB was stopped by SIGKILL while it ran with ${runSettings()}. The system stops a process this way when memory runs out: free some memory, or set GTFS_VIZ_DUCKDB_MEMORY_LIMIT ${duckDbMemoryLimit ? "lower (such as 2GB)" : "below DuckDB's default (such as 4GB on a 16 GB machine)"} so that DuckDB spills to disk sooner${duckDbThreads === 1 ? "" : " and GTFS_VIZ_DUCKDB_THREADS to 1"}.`
    : `DuckDB crashed with ${signal}.`;

// A DuckDB failure, with the guidance for an extension too old to validate, a run out of memory or a
// DuckDB the system stopped. A crash keeps DuckDB's own stderr, with the hint after it.
const explainDuckDbFailure = (error: unknown, repository: string) => {
  if (!(error instanceof Error)) return error;
  const missing = MISSING_FUNCTION.exec(error.message);
  if (missing) return tooOldExtension(repository, missing[1], error);
  if (MEMORY_ERROR.test(error.message)) return new Error(`${error.message.trimEnd()}\n${memoryHint()}`, { cause: error });
  const { signal, stderr } = error as DuckDbProcessError;
  if (signal) {
    const own = (stderr ?? "").trimEnd();
    return new Error(own ? `${own}\n${signalHint(signal)}` : signalHint(signal), { cause: error });
  }
  return error;
};

const NOTICES_SQL =
  "SELECT code, severity, filename, csv_row_number, notice::VARCHAR AS notice FROM gtfs_validation_notices ORDER BY code, filename NULLS FIRST, csv_row_number NULLS FIRST, notice::VARCHAR;";

const statementsSql = (directory: string, date: string) =>
  `SELECT step, section, file, sql FROM gtfs_validate_sql(${sqlString(directory)}, ${sqlString(date)}) ORDER BY step;`;

// The script the second DuckDB process reads: the session settings, then each statement on its own,
// ended on a line of its own so that a trailing comment never joins it to the next. The DuckDB CLI runs
// and commits each statement separately, so a working table a statement replaces or empties is freed
// then, not at the end. Only the last statement prints its rows (the summary), then the notices query.
const statementScript = (session: string, statements: Statement[], notices: boolean) => {
  const end = ({ sql }: Statement) => `${sql}\n;\n`;
  return [
    `${session}\n`,
    ".mode trash\n",
    ...statements.slice(0, -1).map(end),
    ".mode json\n",
    end(statements[statements.length - 1]),
    ...(notices ? [`${NOTICES_SQL}\n`] : []),
  ].join("");
};

// Validates `directory` in two in-memory DuckDB processes with the gtfs extension loaded: the first only
// lists the statements PRAGMA gtfs_validate would run (gtfs_validate_sql), the second runs them one by one
// from a script file (never argv, which is too small for them), then the notices query when the format
// prints them. Both spill into a new private work directory in TMPDIR, which is removed afterwards, or into
// GTFS_VIZ_DUCKDB_TEMP_DIRECTORY when that is set.
const runValidation = (directory: string, run: Run, cleanup: SignalCleanup) =>
  inTemporaryDirectory(
    cleanup,
    async (work) => {
      const { repository, args } = await defaultExtensionStartup();
      const session = buildDuckDbSessionSql(undefined, path.resolve(work, "duckdb-temp"));
      try {
        const listed = await runDuckDb(["-bail", "-json", ...args, ":memory:", "-c", `${session}\n${statementsSql(directory, run.date)}`], repository);
        const statements = parseStatements(listed.stdout);
        const script = path.resolve(work, "validate.sql");
        await writeFile(script, statementScript(session, statements, run.notices), { mode: 0o600 });
        // gtfs installed and loaded in the first process, so an error here comes from a statement (every one
        // names a gtfs_* macro), never from installing: no install guidance.
        const { stdout } = await runDuckDbCommand(["-bail", "-json", ...args, ":memory:", "-f", script]);
        return parseValidationOutput(stdout);
      } catch (error) {
        throw explainDuckDbFailure(error, repository);
      }
    },
    { prefix: "gtfs-tools-validate-work-", readByDuckDb: false },
  );

// The notice codes a validation can report: every code of gtfs_validation_rules() that can fire for the
// files it reads (reachable), with its fields as comma-joined lists (field names have no comma). DuckDB 1.4
// joins an empty list to NULL, not '' (missing_calendar_and_calendar_date_files has no field).
const RULES_SQL =
  "SELECT code, severity, coalesce(array_to_string(notice_fields, ','), '') AS fields, coalesce(array_to_string(notice_field_types, ','), '') AS field_types, summary FROM gtfs_validation_rules() WHERE reachable ORDER BY code;";

// The official validator's description of the one code the CLI reports itself (release-9.0.1 rules.json).
const SUBFOLDER_RULE: Rule = { code: "invalid_input_files_in_subfolder", severity: "ERROR", fields: [], fieldTypes: [], summary: "At least 1 GTFS file is in a subfolder." };

// Lists the notice codes from one in-memory DuckDB process with the gtfs extension loaded (no feed, no
// spill), plus invalid_input_files_in_subfolder.
const listRules = async (): Promise<Rule[]> => {
  const { repository, args } = await defaultExtensionStartup();
  try {
    const { stdout } = await runDuckDb(["-bail", "-json", ...args, ":memory:", "-c", RULES_SQL], repository);
    const rules = parseRules(stdout);
    return rules.some((rule) => rule.code === SUBFOLDER_RULE.code) ? rules : sortRules([...rules, SUBFOLDER_RULE]);
  } catch (error) {
    throw explainDuckDbFailure(error, repository);
  }
};

const printRules = (rules: Rule[], format: Format) => {
  if (format === "json") {
    const entries = rules.map((rule) => ({
      code: rule.code,
      severity: rule.severity,
      fields: Object.fromEntries(rule.fields.map((field, index) => [field, rule.fieldTypes[index] ?? null])),
      summary: rule.summary,
    }));
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
  } else if (format === "csv") process.stdout.write(renderRulesCsv(rules));
  else process.stdout.write(renderRulesTable(rules));
};

// The name `file` has among a directory's `names`: the exact name, else the first name equal to it without
// case (the official validator lowercases names).
const findFile = (names: string[], file: string) => (names.includes(file) ? file : names.find((name) => name.toLowerCase() === file));

// The official validator's GTFS file names (GtfsFiles): one of them in a folder of a zip is an ERROR,
// invalid_input_files_in_subfolder.
const GTFS_FILE_NAMES = new Set([
  "agency.txt",
  "stops.txt",
  "routes.txt",
  "trips.txt",
  "stop_times.txt",
  "calendar.txt",
  "calendar_dates.txt",
  "fare_attributes.txt",
  "fare_rules.txt",
  "fare_media.txt",
  "fare_products.txt",
  "fare_leg_rules.txt",
  "fare_transfer_rules.txt",
  "areas.txt",
  "stop_areas.txt",
  "shapes.txt",
  "frequencies.txt",
  "transfers.txt",
  "pathways.txt",
  "levels.txt",
  "translations.txt",
  "feed_info.txt",
  "attributions.txt",
]);

// GtfsInput.containsGtfsFileInSubfolder for one entry: its name split on "/" as Java splits it (trailing
// empty parts dropped) has a folder and ends with a GTFS file name, compared with case.
const isGtfsFileInSubfolder = (entry: string) => {
  const parts = entry.split("/");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.length > 1 && GTFS_FILE_NAMES.has(parts[parts.length - 1]);
};

const SUBFOLDER_CODE = "invalid_input_files_in_subfolder";
const SEVERITY_RANK: Record<Severity, number> = { ERROR: 0, WARNING: 1, INFO: 2 };

// Adds the official validator's invalid_input_files_in_subfolder ERROR (a notice without fields) to a
// result, in the summary's order: severity, then code.
const withSubfolderNotice = (result: ValidationResult, run: Run): ValidationResult => {
  const row: SummaryRow = { severity: "ERROR", code: SUBFOLDER_CODE, totalNotices: 1 };
  const summary = [...result.summary, row].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  );
  const notices = run.notices
    ? [...result.notices, { code: SUBFOLDER_CODE, severity: "ERROR", filename: null, csvRowNumber: null, notice: "{}" }]
    : result.notices;
  return { summary, notices };
};

const shownNames = (names: string[]) => names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");

// Extraction stops before it would leave less than this much free space on the temporary directory's disk.
const FREE_SPACE_RESERVE_MIB = 512;

// The bytes the extracted files may take: the free space of the disk holding `directory`, less the
// reserve. Unlimited, with a note, where Node.js cannot tell (fs.statfs needs Node.js 18.15 or later).
const extractionBudget = async (directory: string) => {
  if (typeof fsPromises.statfs !== "function") {
    console.error("Free disk space is not checked while extracting the zip: that needs Node.js 18.15 or later.");
    return Infinity;
  }
  const { bavail, bsize } = await fsPromises.statfs(directory);
  return Math.max(0, Number(bavail) * Number(bsize) - FREE_SPACE_RESERVE_MIB * 1024 ** 2);
};

// Extracts the files the rules cover into `directory`, read as the official validator reads a zip: for
// each file, the first entry at the root, in zip order, whose name equals it without case. A missing file
// is left out (the validator reports missing files itself), and two entries with that exact name are
// refused, since `unzip` would join them. Resolves to whether a GTFS file sits in a folder of the zip.
const extractFeed = async (zipPath: string, directory: string) => {
  const entries = await listZipEntries(zipPath);
  const root = entries.filter((entry) => !entry.includes("/"));
  const files: [string, string][] = [];
  const later: string[] = [];
  for (const file of VALIDATED_FILES) {
    const matches = root.filter((name) => name.toLowerCase() === file);
    if (matches.length === 0) continue;
    const entry = matches[0];
    const copies = matches.filter((name) => name === entry).length;
    if (copies > 1) throw new Error(`The zip has ${copies} entries named ${entry}: remove the extra ones and validate again.`);
    files.push([file, entry]);
    later.push(...matches.slice(1));
  }
  if (later.length > 0) {
    console.error(safeTerminalText(`Not validated, an earlier entry has the same name without case (the official validator reads the first): ${shownNames(later)}`));
  }
  const inFolders = entries.filter(isGtfsFileInSubfolder);
  if (inFolders.length > 0) {
    console.error(safeTerminalText(`Not validated, in a folder of the zip (the official validator reads only its root and reports ${SUBFOLDER_CODE}): ${shownNames(inFolders)}`));
  }
  let budget = await extractionBudget(directory);
  for (const [file, entry] of files) {
    try {
      budget -= await extractZipEntry(zipPath, entry, path.join(directory, file), budget);
    } catch (error) {
      if (!(error instanceof EntryTooLargeError)) throw error;
      throw new Error(
        `Not enough free disk space to extract ${entry}: extraction stops before it would leave less than ${FREE_SPACE_RESERVE_MIB} MiB free on the disk of ${os.tmpdir()}.`,
        { cause: error },
      );
    }
  }
  return inFolders.length > 0;
};

// Runs `validate` on a new private (0700) temporary directory, which is always removed afterwards: on
// success, on failure and, through `cleanup`, on Ctrl-C or SIGTERM (which also kill DuckDB). A directory
// whose files DuckDB reads by path (`readByDuckDb`) must not have *, ? or [ in its path.
const inTemporaryDirectory = async <T>(
  cleanup: SignalCleanup,
  validate: (directory: string) => Promise<T>,
  { prefix = "gtfs-tools-validate-", readByDuckDb = true } = {},
) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup.add(directory);
  try {
    if (readByDuckDb && GLOB_CHARACTER.test(directory)) {
      throw new Error(`The temporary directory ${directory} has *, ? or [, which DuckDB reads as a file pattern: set TMPDIR to a directory without them.`);
    }
    return await validate(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

// Validates a zip from a temporary directory holding only the extracted files, with the official
// validator's invalid_input_files_in_subfolder when a GTFS file sits in a folder of the zip.
const validateZip = (zipPath: string, run: Run, cleanup: SignalCleanup) =>
  inTemporaryDirectory(cleanup, async (directory) => {
    const inSubfolder = await extractFeed(zipPath, directory);
    const result = await runValidation(directory, run, cleanup);
    return inSubfolder ? withSubfolderNotice(result, run) : result;
  });

// A directory is validated as it is, unless the extension would misread it: when a file's name has another
// case (Stops.txt), which the official validator reads but the extension does not find on a case-sensitive
// disk, or when its path has *, ? or [, which DuckDB reads as a file pattern. It is then validated through
// a temporary directory of links with the lowercase names.
const validateDirectory = async (directory: string, run: Run, cleanup: SignalCleanup) => {
  const names = (await readdir(directory, { withFileTypes: true })).filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
  const files = VALIDATED_FILES.flatMap((file) => {
    const name = findFile(names, file);
    return name ? [[file, name] as const] : [];
  });
  if (!GLOB_CHARACTER.test(directory) && files.every(([file, name]) => file === name)) return runValidation(directory, run, cleanup);
  return inTemporaryDirectory(cleanup, async (links) => {
    for (const [file, name] of files) await symlink(path.join(directory, name), path.join(links, file));
    return runValidation(links, run, cleanup);
  });
};

// A directory of .txt files is validated as it is; a zip path gets import's checks.
const validateLocal = async (input: string, run: Run, cleanup: SignalCleanup) => {
  const resolved = path.resolve(input);
  if ((await stat(resolved).catch(() => undefined))?.isDirectory()) {
    if (CONTROL_CHARACTER.test(resolved)) throw new Error("The directory path has a control character, such as a line break: rename it and validate again.");
    return validateDirectory(resolved, run, cleanup);
  }
  return validateZip(await validateFeed(input), run, cleanup);
};

// Downloads exactly as import does (downloads/<random>.zip, checked to be a zip), then validates the
// zip. The download is removed once extracted, and on failure or Ctrl-C/SIGTERM.
const validateRemote = async (source: RemoteFeedSource, run: Run, cleanup: SignalCleanup) => {
  const download = await downloadFeed(source, downloadsDir, cleanup);
  try {
    return await validateZip(download.file, run, cleanup);
  } finally {
    await rm(download.file, { force: true });
  }
};

const validateSource = async (source: FeedSource, run: Run) => {
  const cleanup = cleanupOnSignal();
  try {
    return source.kind === "local" ? await validateLocal(source.path, run, cleanup) : await validateRemote(source, run, cleanup);
  } finally {
    cleanup.dispose();
  }
};

const validationFailed = (label: string, message: string) => {
  console.error(`Validation failed: ${safeTerminalText(label)}`);
  console.error(safeTerminalText(message));
  return EXIT_FAILED;
};

// Runs `gtfs-tools validate` and returns its exit code.
export const commandValidate = async (args: Args): Promise<number> => {
  let options: Options;
  try {
    options = parseOptions(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message);
    return EXIT_FAILED;
  }
  if (options.rules) {
    try {
      printRules(await listRules(), options.format);
      return EXIT_PASSED;
    } catch (error) {
      console.error("Could not list the validation rules");
      console.error(safeTerminalText(error instanceof Error ? error.message : String(error)));
      return EXIT_FAILED;
    }
  }
  // As for import, a source is only ever shown parsed and validated, or as "<scheme>://…".
  let source: FeedSource;
  try {
    source = parseFeedSource(options.feed);
  } catch (error) {
    return validationFailed(sourceLabel(options.feed), error instanceof Error ? error.message : String(error));
  }
  const label = source.kind === "local" ? path.basename(path.resolve(source.path)).replace(new RegExp(CONTROL_CHARACTER, "g"), "\ufffd") : source.label;
  try {
    const result = await validateSource(source, { date: options.date, notices: options.format !== "table" });
    if (options.format === "json") process.stdout.write(`${JSON.stringify(buildReport(result, label, options.date), null, 2)}\n`);
    else if (options.format === "csv") process.stdout.write(renderCsv(result));
    else process.stdout.write(renderTable(result, label, options.date));
    return result.summary.some((row) => row.severity === "ERROR" && row.totalNotices > 0) ? EXIT_ERRORS : EXIT_PASSED;
  } catch (error) {
    // DuckDB and fetch errors may echo the URL with its query string.
    return validationFailed(label, redactSource(error instanceof Error ? error.message : String(error), options.feed));
  }
};
