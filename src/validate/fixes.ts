// The edits gtfs_validation_fixes() works out for a validated feed: the queries, their rows, and how `validate --fixes`
// and `validate --fix` print them.
import type { RecordEdit } from "../feed/csv.js";
import { safeTerminalText } from "../output/safe-text.js";
import {
  buildReport,
  countNotices,
  countsLine,
  csvLines,
  isRecord,
  jsonArrays,
  parseNotice,
  plural,
  tableLines,
  unexpected,
} from "./report.js";
import type { Severity, SummaryRow, ValidationResult } from "./report.js";

const SOURCE = "gtfs_validation_fixes";

// What a run asks of the fixes: a summary by code, every edit with its notice, or only what making the edits needs,
// of the given codes or of all.
// `named` are the codes the user named: all must have a fix, also when `codes` is undefined (all).
export type FixQuery = { rows: "summary" | "edits" | "plan"; codes?: string[]; named?: string[] };

// Printed before the statements that validate, so that an extension without fixes, or a code without one, is refused
// before the validation runs.
export const FIXABLE_CODES_SQL = "SELECT code AS fixable_code FROM gtfs_validation_fixable_codes() ORDER BY code;";

export const parseFixableCodes = (stdout: string) =>
  jsonArrays(stdout)
    .flat()
    .flatMap((row) => (isRecord(row) && typeof row.fixable_code === "string" ? [row.fixable_code] : []));

const sqlList = (codes: string[]) => codes.map((code) => `'${code.replaceAll("'", "''")}'`).join(", ");

export const fixesSql = ({ rows, codes }: FixQuery) => {
  const where = codes ? ` WHERE code IN (${sqlList(codes)})` : "";
  if (rows === "summary") {
    return `SELECT code, severity, count(*) AS edits, count(DISTINCT notice::VARCHAR) AS notices, arg_min(json_object('filename', filename, 'csv_row_number', csv_row_number, 'action', action, 'field', field, 'old_value', old_value, 'new_value', new_value)::VARCHAR, {'f': filename, 'r': csv_row_number, 'c': field}) AS example FROM gtfs_validation_fixes()${where} GROUP BY code, severity, step ORDER BY step;`;
  }
  if (rows === "edits") {
    return `SELECT code, severity, filename, csv_row_number, action, field, old_value, new_value, description, notice::VARCHAR AS notice FROM gtfs_validation_fixes()${where} ORDER BY filename, csv_row_number, step, field, notice::VARCHAR;`;
  }
  return `SELECT filename, csv_row_number, action, field, new_value FROM gtfs_validation_fixes()${where} ORDER BY filename, csv_row_number, step, field, notice::VARCHAR;`;
};

const text = (value: unknown) => (value === null || value === undefined ? null : String(value));

// What an edit does: the columns every query of edits returns.
type Change = { filename: string; csvRowNumber: number; action: "update" | "delete"; field: string | null; newValue: string | null };

const toChange = (row: Record<string, unknown>): Change => {
  const { filename, action } = row;
  const csvRowNumber = Number(row.csv_row_number);
  const field = text(row.field);
  if (typeof filename !== "string" || !Number.isInteger(csvRowNumber) || !(action === "delete" || (action === "update" && field !== null))) {
    throw unexpected("a row that is not an edit", SOURCE);
  }
  return { filename, csvRowNumber, action, field, newValue: text(row.new_value) };
};

// The edits of each file (rows: "plan"), in the order they apply.
export const editsByFile = (result: ValidationResult) => {
  const files = new Map<string, RecordEdit[]>();
  for (const row of result.fixes) {
    const { filename, csvRowNumber, action, field, newValue } = toChange(row);
    const edits = files.get(filename) ?? [];
    if (edits.length === 0) files.set(filename, edits);
    edits.push(action === "delete" ? { row: csvRowNumber, field: null, value: null } : { row: csvRowNumber, field, value: newValue });
  }
  return files;
};

// Every edit (rows: "edits") as --format json prints it.
const editList = (result: ValidationResult) =>
  result.fixes.map((row) => {
    if (typeof row.code !== "string" || typeof row.severity !== "string" || typeof row.notice !== "string") {
      throw unexpected("an edit without code, severity and notice", SOURCE);
    }
    const { filename, csvRowNumber, action, field, newValue } = toChange(row);
    return {
      code: row.code,
      severity: row.severity,
      filename,
      csvRowNumber,
      action,
      field,
      oldValue: text(row.old_value),
      newValue,
      description: text(row.description),
      notice: parseNotice({ code: row.code, notice: row.notice }),
    };
  });

export const renderFixesJson = (result: ValidationResult) => `${JSON.stringify(editList(result), null, 2)}\n`;

export const renderFixesCsv = (result: ValidationResult) =>
  csvLines([
    ["code", "severity", "filename", "csv_row_number", "action", "field", "old_value", "new_value", "description", "notice"],
    ...editList(result).map((edit) => [
      edit.code,
      edit.severity,
      edit.filename,
      edit.csvRowNumber,
      edit.action,
      edit.field,
      edit.oldValue,
      edit.newValue,
      edit.description,
      JSON.stringify(edit.notice),
    ]),
  ]);

const EXAMPLE_LENGTH = 40;
// A value as one line: a line break or tab as its escape, and in quotes when it starts or ends with a space, so that an edit
// of only those can be seen. A long value is cut as before, inside the quotes.
const shownValue = (value: string | null) => {
  if (!value) return "(empty)";
  const safe = safeTerminalText(value.replace(/[\n\r\t]/g, (character) => (character === "\n" ? "\\n" : character === "\r" ? "\\r" : "\\t")));
  const cut = safe.length > EXAMPLE_LENGTH ? `${safe.slice(0, EXAMPLE_LENGTH - 1)}…` : safe;
  return /^ | $/.test(value) ? `"${cut}"` : cut;
};

const shownExample = (json: unknown) => {
  const row = typeof json === "string" ? (JSON.parse(json) as unknown) : undefined;
  if (!isRecord(row)) throw unexpected("a summary row without an example", SOURCE);
  const { filename, csvRowNumber, action, field, newValue } = toChange(row);
  const place = safeTerminalText(`${filename} line ${csvRowNumber}`);
  return action === "delete" ? `${place}: deleted` : `${place}, ${safeTerminalText(field ?? "")}: ${shownValue(text(row.old_value))} → ${shownValue(newValue)}`;
};

const problems = (summary: SummaryRow[]) => {
  const { errors, warnings } = countNotices(summary);
  return errors + warnings;
};

// The terminal list of fixes (rows: "summary"): what they do for each code, with one example.
export const renderFixesTable = (result: ValidationResult, label: string, date: string, copy: string) => {
  const total = new Map(result.summary.map((row) => [row.code, row.totalNotices]));
  let edits = 0;
  let fixable = 0;
  const rows = result.fixes.map((row) => {
    const [codeEdits, notices] = [Number(row.edits), Number(row.notices)];
    if (typeof row.code !== "string" || typeof row.severity !== "string" || !Number.isInteger(codeEdits) || !Number.isInteger(notices)) {
      throw unexpected("a summary row without code, severity, edits and notices", SOURCE);
    }
    edits += codeEdits;
    fixable += notices;
    return [row.severity, safeTerminalText(row.code), `${notices} of ${total.get(row.code) ?? notices}`, String(codeEdits), shownExample(row.example)];
  });
  const lines = [`Fixes for ${safeTerminalText(label)}, validated for ${date} with the gtfs DuckDB extension`, ""];
  if (rows.length === 0) {
    lines.push(`No fixes: the feed's own data does not answer any of its ${plural(problems(result.summary), "error or warning", "errors and warnings")}.`);
  } else {
    lines.push(
      ...tableLines(["severity", "code", "notices fixed", "edits", "first edit"], rows),
      "",
      `${plural(edits, "edit")} for ${fixable} of ${plural(problems(result.summary), "error or warning", "errors and warnings")}. Nothing was changed.`,
      "List every edit: --fixes --format csv (or json)",
      `Make them in a copy and validate it: --fix all --output ${copy}`,
    );
  }
  return `${lines.join("\n")}\n`;
};

// What --fix did: the feed it read, the copy it wrote (its name, and its path as given to --output) and the edits of each
// file.
export type Fixed = { input: string; output: string; path: string; files: { filename: string; edits: number }[]; before: ValidationResult };

export const fixedLine = ({ input, path, files }: Fixed) => {
  const edits = files.reduce((sum, file) => sum + file.edits, 0);
  const made = edits === 0 ? "no edits to make" : `${plural(edits, "edit")} in ${files.map((file) => `${file.filename} (${file.edits})`).join(", ")}`;
  return safeTerminalText(`Fixed ${input}: ${made}. Wrote ${path}.`);
};

// The report of the copy, with what was done under `fixes`.
export const buildFixedReport = (after: ValidationResult, fixed: Fixed, date: string) => ({
  ...buildReport(after, fixed.output, date),
  fixes: {
    gtfsInput: fixed.input,
    files: fixed.files,
    before: {
      counts: countNotices(fixed.before.summary),
      notices: fixed.before.summary.map(({ code, severity, totalNotices }) => ({ code, severity, totalNotices })),
    },
  },
});

const SEVERITY_ORDER: Severity[] = ["ERROR", "WARNING", "INFO"];

// The terminal report of --fix: the notices of each code before and after.
export const renderFixedTable = (after: ValidationResult, fixed: Fixed, date: string) => {
  const count = (result: ValidationResult, code: string) => result.summary.find((row) => row.code === code)?.totalNotices ?? 0;
  const codes = new Map([...fixed.before.summary, ...after.summary].map((row) => [row.code, row.severity]));
  const rows = [...codes]
    .sort(([a, x], [b, y]) => SEVERITY_ORDER.indexOf(x) - SEVERITY_ORDER.indexOf(y) || (a < b ? -1 : 1))
    .map(([code, severity]) => [severity, safeTerminalText(code), String(count(fixed.before, code)), String(count(after, code))]);
  return `${[
    fixedLine(fixed),
    `Validated ${safeTerminalText(fixed.output)} for ${date} with the gtfs DuckDB extension`,
    "",
    ...(rows.length > 0 ? [...tableLines(["severity", "code", "before", "after"], rows), ""] : []),
    `Before: ${countsLine(countNotices(fixed.before.summary))}`,
    `After:  ${countsLine(countNotices(after.summary))}`,
  ].join("\n")}\n`;
};
