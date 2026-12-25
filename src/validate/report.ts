import { safeTerminalText } from "../output/safe-text.js";

export type Severity = "ERROR" | "WARNING" | "INFO";

// One row of PRAGMA gtfs_validate: a code and how many notices it has.
export type SummaryRow = { severity: Severity; code: string; totalNotices: number };

// One row of gtfs_validation_notices; `notice` is the MobilityData notice object as JSON text.
export type NoticeRow = {
  code: string;
  severity: string;
  filename: string | null;
  csvRowNumber: number | null;
  notice: string;
};

// `fixes` holds the rows of the query of gtfs_validation_fixes() a run asked for, if any (see fixes.ts).
export type ValidationResult = { summary: SummaryRow[]; notices: NoticeRow[]; fixes: Record<string, unknown>[] };

// The files the validated rules cover: the ones the gtfs extension imports.
export const VALIDATED_FILES = [
  "stops.txt",
  "pathways.txt",
  "routes.txt",
  "trips.txt",
  "stop_times.txt",
  "shapes.txt",
  "calendar.txt",
  "calendar_dates.txt",
] as const;

export const unexpected = (detail: string, source = "gtfs_validate") => new Error(`Unexpected DuckDB output from ${source}: ${detail}`);

// The JSON arrays DuckDB's -json mode printed, one per statement, skipping any other line (DuckDB 2.0
// can print WARNING lines on stdout). Each array starts on a line of its own and DuckDB prints one row
// per line, so an array can only end on a line ending with "]": parsing is tried only there, which
// keeps it linear in the number of rows.
export const jsonArrays = (stdout: string) => {
  const arrays: unknown[][] = [];
  let pending: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (pending.length === 0 && !line.startsWith("[")) continue;
    pending.push(line);
    if (!line.trimEnd().endsWith("]")) continue;
    try {
      const value = JSON.parse(pending.join("\n"));
      if (Array.isArray(value)) arrays.push(value);
      pending = [];
    } catch {}
  }
  if (pending.length > 0) throw unexpected("an incomplete JSON result");
  return arrays;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toSummaryRow = (row: Record<string, unknown>): SummaryRow => {
  const { severity, code } = row;
  const totalNotices = Number(row.total_notices);
  if ((severity !== "ERROR" && severity !== "WARNING" && severity !== "INFO") || typeof code !== "string" || !Number.isFinite(totalNotices)) {
    throw unexpected("a summary row without severity, code and total_notices");
  }
  return { severity, code, totalNotices };
};

const toNoticeRow = (row: Record<string, unknown>): NoticeRow => {
  const { code, severity, filename } = row;
  const csvRowNumber = row.csv_row_number === null || row.csv_row_number === undefined ? null : Number(row.csv_row_number);
  // A JSON-typed column may arrive as an object rather than as text.
  const notice = typeof row.notice === "string" ? row.notice : JSON.stringify(row.notice ?? {});
  if (typeof code !== "string" || typeof severity !== "string") throw unexpected("a notice row without code and severity");
  return {
    code,
    severity,
    filename: typeof filename === "string" ? filename : null,
    csvRowNumber: csvRowNumber !== null && Number.isFinite(csvRowNumber) ? csvRowNumber : null,
    notice,
  };
};

// The summary (PRAGMA gtfs_validate), the notices (gtfs_validation_notices) and the fixes
// (gtfs_validation_fixes) from DuckDB's -json output. Each result is recognised by its columns, so an empty
// result printed as [] or not at all reads the same.
export const parseValidationOutput = (stdout: string): ValidationResult => {
  const result: ValidationResult = { summary: [], notices: [], fixes: [] };
  for (const rows of jsonArrays(stdout)) {
    for (const row of rows) {
      if (!isRecord(row)) throw unexpected("a row that is not an object");
      if ("total_notices" in row) result.summary.push(toSummaryRow(row));
      else if ("action" in row || "edits" in row) result.fixes.push(row);
      else if ("notice" in row) result.notices.push(toNoticeRow(row));
      else throw unexpected(`a row with columns ${Object.keys(row).join(", ")}`);
    }
  }
  return result;
};

// One row of gtfs_validate_sql: a statement PRAGMA gtfs_validate would run, and its place in the run.
export type Statement = { step: number; sql: string };

// The statements gtfs_validate_sql returned (DuckDB's -json output), in step order. The codes with a fix can
// be listed in the same run (parseFixableCodes).
export const parseStatements = (stdout: string): Statement[] => {
  const statements: Statement[] = [];
  for (const rows of jsonArrays(stdout)) {
    for (const row of rows) {
      if (isRecord(row) && "fixable_code" in row) continue;
      const step = isRecord(row) ? Number(row.step) : NaN;
      if (!isRecord(row) || typeof row.sql !== "string" || !Number.isFinite(step)) {
        throw unexpected("a row without step and sql", "gtfs_validate_sql");
      }
      statements.push({ step, sql: row.sql });
    }
  }
  if (statements.length === 0) throw unexpected("no statements", "gtfs_validate_sql");
  return statements.sort((a, b) => a.step - b.step);
};

// One notice code validate can report: its severity, the names and validator types of its notices'
// fields (parallel lists), and the official validator's short summary.
export type Rule = { code: string; severity: Severity; fields: string[]; fieldTypes: string[]; summary: string };

const RULE_SEVERITY_RANK: Record<Severity, number> = { ERROR: 0, WARNING: 1, INFO: 2 };

// A comma-joined list; NULL (DuckDB 1.4's array_to_string of an empty list) is the empty list too.
const commaList = (value: string | null) => (value === null || value === "" ? [] : value.split(","));

// The rows of `SELECT code, severity, fields, field_types, summary` over gtfs_validation_rules() (DuckDB's
// -json output; `fields` and `field_types` are comma-joined lists), in the summary's order: severity, then code.
export const parseRules = (stdout: string): Rule[] => {
  const rules: Rule[] = [];
  for (const rows of jsonArrays(stdout)) {
    for (const row of rows) {
      if (!isRecord(row)) throw unexpected("a row that is not an object", "gtfs_validation_rules");
      const { code, severity, fields, field_types: fieldTypes, summary } = row;
      if (
        typeof code !== "string" ||
        (severity !== "ERROR" && severity !== "WARNING" && severity !== "INFO") ||
        (typeof fields !== "string" && fields !== null) ||
        (typeof fieldTypes !== "string" && fieldTypes !== null) ||
        typeof summary !== "string"
      ) {
        throw unexpected("a row without code, severity, fields, field_types and summary", "gtfs_validation_rules");
      }
      rules.push({ code, severity, fields: commaList(fields), fieldTypes: commaList(fieldTypes), summary });
    }
  }
  if (rules.length === 0) throw unexpected("no rules", "gtfs_validation_rules");
  return sortRules(rules);
};

export const sortRules = (rules: Rule[]) =>
  [...rules].sort((a, b) => RULE_SEVERITY_RANK[a.severity] - RULE_SEVERITY_RANK[b.severity] || compareText(a.code, b.code));

// A terminal table: a header, a rule under it and the rows, with columns as wide as their widest value.
export const tableLines = (header: string[], rows: string[][]) => {
  const widths = header.map((title, index) => rows.reduce((width, row) => Math.max(width, row[index].length), title.length));
  const render = (values: string[]) => values.map((value, index) => value.padEnd(widths[index])).join("  ").trimEnd();
  return [render(header), widths.map((width) => "─".repeat(width)).join("  "), ...rows.map(render)];
};

// The terminal list of rules: severity, code and summary. Every value comes from DuckDB, so it goes
// through safeTerminalText.
export const renderRulesTable = (rules: Rule[]) => {
  const rows = rules.map((rule) => [rule.severity, safeTerminalText(rule.code), safeTerminalText(rule.summary)]);
  return [
    `${rules.length} notice codes gtfs-tools validate can report (fields: --rules --format json or csv)`,
    "",
    ...tableLines(["severity", "code", "summary"], rows),
  ].join("\n") + "\n";
};

export const renderRulesCsv = (rules: Rule[]) =>
  csvLines([
    ["code", "severity", "fields", "summary"],
    ...rules.map((rule) => [rule.code, rule.severity, rule.fields.join(" "), rule.summary]),
  ]);

export type Counts = { errors: number; warnings: number; infos: number };

export const countNotices = (summary: SummaryRow[]): Counts => {
  const total = (severity: Severity) =>
    summary.filter((row) => row.severity === severity).reduce((sum, row) => sum + row.totalNotices, 0);
  return { errors: total("ERROR"), warnings: total("WARNING"), infos: total("INFO") };
};

export const plural = (count: number, word: string, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;

export const countsLine = ({ errors, warnings, infos }: Counts) =>
  `${plural(errors, "error")}, ${plural(warnings, "warning")}, ${plural(infos, "info")}`;

const compareNullsFirst = <T>(a: T | null, b: T | null, compare: (x: T, y: T) => number) =>
  a === null ? (b === null ? 0 : -1) : b === null ? 1 : compare(a, b);

const compareText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

// Notices in report order: by the summary's code order, then filename, then csv row number (missing
// values first), then the notice's JSON text, so the order never depends on DuckDB's.
const orderedNotices = (result: ValidationResult) => {
  const rank = new Map(result.summary.map((row, index) => [row.code, index]));
  const codeRank = (code: string) => rank.get(code) ?? result.summary.length;
  return [...result.notices].sort(
    (a, b) =>
      codeRank(a.code) - codeRank(b.code) ||
      compareText(a.code, b.code) ||
      compareNullsFirst(a.filename, b.filename, compareText) ||
      compareNullsFirst(a.csvRowNumber, b.csvRowNumber, (x, y) => x - y) ||
      compareText(a.notice, b.notice),
  );
};

// As the validator does, the extension writes a number too large to read (1e999) as Infinity, which is not JSON: it
// becomes text. The first alternative steps over strings, where the word is only text.
const NOT_FINITE = /"(?:[^"\\]|\\.)*"|-?Infinity|NaN/g;

export const parseNotice = (notice: Pick<NoticeRow, "code" | "notice">) => {
  try {
    return JSON.parse(notice.notice.replace(NOT_FINITE, (text) => (text.startsWith('"') ? text : `"${text}"`))) as unknown;
  } catch {
    throw unexpected(`a ${notice.code} notice that is not JSON`);
  }
};

// The MobilityData report.json shape: a summary, then one entry per code in the summary's order,
// with every notice of that code (not capped) as its sampleNotices.
export const buildReport = (result: ValidationResult, label: string, date: string) => {
  const byCode = new Map<string, unknown[]>();
  for (const notice of orderedNotices(result)) {
    const list = byCode.get(notice.code) ?? [];
    list.push(parseNotice(notice));
    byCode.set(notice.code, list);
  }
  return {
    summary: {
      validator: "gtfs DuckDB extension",
      dateForValidation: date,
      gtfsInput: label,
      counts: countNotices(result.summary),
    },
    notices: result.summary.map((row) => ({
      code: row.code,
      severity: row.severity,
      totalNotices: row.totalNotices,
      sampleNotices: byCode.get(row.code) ?? [],
    })),
  };
};

// RFC 4180: a field holding a comma, a double quote, CR or LF is quoted, with quotes doubled.
const csvField = (value: string | number | null) => {
  const text = value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const csvLines = (rows: (string | number | null)[][]) => rows.map((row) => `${row.map(csvField).join(",")}\r\n`).join("");

export const renderCsv = (result: ValidationResult) =>
  csvLines([
    ["code", "severity", "filename", "csv_row_number", "notice"],
    ...orderedNotices(result).map((notice) => [notice.code, notice.severity, notice.filename, notice.csvRowNumber, notice.notice]),
  ]);

// The terminal report. Codes and the source label may come from the feed or a server, so every value
// goes through safeTerminalText.
export const renderTable = (result: ValidationResult, label: string, date: string) => {
  const lines = [`Validated ${safeTerminalText(label)} for ${date} with the gtfs DuckDB extension`, ""];
  if (result.summary.length === 0) {
    lines.push(`No notices: the feed passed the validated rules for ${VALIDATED_FILES.slice(0, -1).join(", ")} and ${VALIDATED_FILES.at(-1)}.`);
  } else {
    const rows = result.summary.map((row) => [row.severity, safeTerminalText(row.code), String(row.totalNotices)]);
    lines.push(...tableLines(["severity", "code", "notices"], rows));
  }
  lines.push("", countsLine(countNotices(result.summary)));
  return lines.join("\n") + "\n";
};
