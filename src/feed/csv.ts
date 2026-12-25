// Edits of a GTFS CSV file that leave every other byte as it is, with records and values read exactly as the gtfs
// extension's validation reads them (gtfs_vc_token_re), whose row numbers the edits use.
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

// Writes `value` (null: empty) in the column `field` of the record that ends on line `row`, or, with `field` null,
// deletes that record.
export type RecordEdit = { row: number; field: string | null; value: string | null };

// Files are read and written as text of one character per byte. The structure of a CSV file is ASCII, so every other
// byte, valid UTF-8 or not, goes through unchanged.
const BYTES = "latin1";
const BOMS = /^(?:\u00ef\u00bb\u00bf){0,2}/;

// Validation trims every character up to the space.
const trim = (text: string) => text.replace(/^[\0- ]+|[\0- ]+$/g, "");

// Where the value starting at `at` ends: at a comma, a line feed or the end of `text`. A quote opens a value only as its
// first character after spaces, and what follows the closing quote still belongs to the value.
const valueEnd = (text: string, at: number) => {
  let end = at;
  while (end < text.length && text[end] !== "\n" && text[end] <= " ") end += 1;
  if (text[end] === '"') {
    end = text.indexOf('"', end + 1);
    while (end >= 0 && text[end + 1] === '"') end = text.indexOf('"', end + 2);
    if (end < 0) return text.length;
  }
  while (end < text.length && text[end] !== "," && text[end] !== "\n") end += 1;
  return end;
};

// The line feed that ends the record starting at `start`, or -1 when `text` ends first. Only a quoted value makes a
// record longer than a line; a line that starts with # is a comment.
const recordEnd = (text: string, start: number) => {
  const lineEnd = text.indexOf("\n", start);
  if (lineEnd < 0 || text[start] === "#" || !text.slice(start, lineEnd).includes('"')) return lineEnd;
  let end = valueEnd(text, start);
  while (text[end] === ",") end = valueEnd(text, end + 1);
  return end < text.length ? end : -1;
};

// The values of a record as they are written, quotes and spaces included.
const splitRecord = (record: string) => {
  const values: string[] = [];
  for (let start = 0; start <= record.length; ) {
    const end = valueEnd(record, start);
    values.push(record.slice(start, end));
    start = end + 1;
  }
  return values;
};

const isQuoted = (written: string) => trim(written).startsWith('"');

const readValue = (written: string) => {
  const text = trim(written);
  return isQuoted(text) ? (/^"((?:[^"]|"")*)/.exec(text)?.[1] ?? "").replaceAll('""', '"') : text;
};

// `value` as it goes in the place of `written`: in quotes when that was, or when it needs them.
const writeValue = (value: string | null, written: string) => {
  if (!value) return "";
  const quoted = isQuoted(written) || /[",\r\n]|^[\0- #]|[\0- ]$/.test(value);
  return Buffer.from(quoted ? `"${value.replaceAll('"', '""')}"` : value, "utf8").toString(BYTES);
};

const countLines = (record: string) => {
  let lines = 1;
  for (let at = record.indexOf("\n"); at >= 0; at = record.indexOf("\n", at + 1)) lines += 1;
  return lines;
};

// Edits a file record by record, in order. Of several edits of one value the last wins, and a deleted record needs none
// of its other edits. A field the header does not have becomes a new last column.
const recordEditor = (edits: RecordEdit[]) => {
  const todo = new Map<number, RecordEdit[]>();
  for (const edit of edits) {
    const list = todo.get(edit.row);
    if (list) list.push(edit);
    else todo.set(edit.row, [edit]);
  }
  let line = 0;
  let columns: string[] | undefined;
  let added: string[] = [];

  const rewrite = (record: string, values: ReadonlyMap<string | null, string | null>) => {
    // The CR of a CRLF line ends the line, not its last value.
    const cr = record.endsWith("\r") ? "\r" : "";
    const written = [...splitRecord(cr ? record.slice(0, -1) : record), ...added.map(() => "")];
    for (const [field, value] of values) {
      const index = columns?.indexOf(field ?? "") ?? -1;
      if (index < 0 || index >= written.length) throw new Error(`Line ${line} has no value for ${field}.`);
      written[index] = writeValue(value, written[index]);
    }
    return written.join(",") + cr;
  };

  return {
    // `record` with its edits, or null when it is deleted.
    edit: (record: string): string | null => {
      line += countLines(record);
      const own = todo.get(line) ?? [];
      todo.delete(line);
      if (own.some((edit) => edit.field === null)) return null;
      const isRow = !record.startsWith("#") && trim(record) !== "";
      if (isRow && !columns) {
        const header = splitRecord(record).map(readValue);
        added = [...new Set(edits.flatMap(({ field }) => (field === null || header.includes(field) ? [] : [field])))].sort();
        columns = [...header, ...added];
        return added.length > 0 ? rewrite(record, new Map(added.map((field) => [field, field]))) : record;
      }
      if (own.length === 0 && !(isRow && added.length > 0)) return record;
      return rewrite(record, new Map(own.map(({ field, value }) => [field, value])));
    },
    // The lines of the edits no record ended on.
    left: () => [...todo.keys()],
  };
};

// Copies the CSV file `source` to the new file `target` with `edits` made, in the order given.
export const editCsvFile = async (source: string, target: string, edits: RecordEdit[]) => {
  const editor = recordEditor(edits);
  await pipeline(
    createReadStream(source, { encoding: BYTES, highWaterMark: 1024 ** 2 }),
    async function* (chunks: AsyncIterable<string>) {
      let text = "";
      let started = false;
      for await (const chunk of chunks) {
        text += chunk;
        let output = "";
        let start = 0;
        if (!started) {
          started = true;
          output = BOMS.exec(text)?.[0] ?? "";
          start = output.length;
        }
        for (let end = recordEnd(text, start); end >= 0; end = recordEnd(text, start)) {
          const record = editor.edit(text.slice(start, end));
          if (record !== null) output += `${record}\n`;
          start = end + 1;
        }
        text = text.slice(start);
        yield Buffer.from(output, BYTES);
      }
      yield Buffer.from(editor.edit(text) ?? "", BYTES);
      const [missing] = editor.left();
      if (missing !== undefined) throw new Error(`No record ends on line ${missing}: the file changed since it was validated.`);
    },
    createWriteStream(target, { flags: "wx" }),
  );
};
