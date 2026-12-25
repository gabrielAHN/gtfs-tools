// src/feed/csv.ts, the edits `validate --fix` makes in a file: records and row numbers as the gtfs extension's
// validation counts them, and every byte that is not edited as it was.
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"

const setup = async (t) => {
  const root = path.resolve(await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-csv-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const module = path.join(root, "csv.mjs")
  await build({ entryPoints: [new URL("../src/feed/csv.ts", import.meta.url).pathname], outfile: module, bundle: true, platform: "node", format: "esm", target: "node18" })
  const { editCsvFile } = await import(module)
  let files = 0
  // The file `content` (text or bytes) with `edits` made, as text.
  const edited = async (content, edits) => {
    files += 1
    const [source, target] = [path.join(root, `${files}.txt`), path.join(root, `${files}.fixed.txt`)]
    await writeFile(source, content)
    await editCsvFile(source, target, edits)
    return Buffer.isBuffer(content) ? readFile(target) : readFile(target, "utf8")
  }
  return { root, edited, editCsvFile }
}
const update = (row, field, value) => ({ row, field, value })
const remove = (row) => ({ row, field: null, value: null })

test("an edit changes its value alone: spaces, quotes, line ends, comments and blank lines stay", async (t) => {
  const { edited } = await setup(t)
  const feed = '\ufeff# note, "\r\nstop_id, stop_name ,"stop_desc"\r\nA, "x ""y""\r\nz" ,1\r\n\r\nB,b,"2"\nC,c,3'
  assert.equal(await edited(feed, []), feed)
  // Rows count lines: A's quoted line break makes its record end on line 4.
  assert.equal(await edited(feed, [update(4, "stop_id", "A1")]), feed.replace("\r\nA,", "\r\nA1,"))
  assert.equal(await edited(feed, [update(4, "stop_name", "z")]), feed.replace(' "x ""y""\r\nz" ', '"z"'))
  // A value that was in quotes stays in quotes, and an emptied one has none.
  assert.equal(await edited(feed, [update(6, "stop_desc", "4")]), feed.replace('"2"', '"4"'))
  assert.equal(await edited(feed, [update(6, "stop_desc", null)]), feed.replace(',"2"', ","))
  // The CR of a CRLF line belongs to the line end.
  assert.equal(await edited("a,b\r\n1,2\r\n", [update(2, "b", "3")]), "a,b\r\n1,3\r\n")
  assert.equal(await edited(feed, [update(7, "stop_desc", "4")]), feed.replace("C,c,3", "C,c,4"))
})

test("a value goes in quotes when it needs them", async (t) => {
  const { edited } = await setup(t)
  const cases = [
    ["Main St, North", '"Main St, North"'],
    ['The "L"', '"The ""L"""'],
    ["two\nlines", '"two\nlines"'],
    [" padded", '" padded"'],
    ["#1", '"#1"'],
    ["Zoë 東京", "Zoë 東京"],
  ]
  for (const [value, written] of cases) assert.equal(await edited("a,b\n1,2\n", [update(2, "a", value)]), `a,b\n${written},2\n`, value)
})

test("a deleted record goes with its line end, and needs none of its other edits", async (t) => {
  const { edited } = await setup(t)
  assert.equal(await edited("a,b\n1,2\n3,4\n5,6\n", [update(3, "a", "9"), remove(3), update(4, "a", "7")]), "a,b\n1,2\n7,6\n")
  // The last record of a file without a final line end, and a record over two lines.
  assert.equal(await edited("a,b\n1,2\n  ", [remove(3)]), "a,b\n1,2\n")
  assert.equal(await edited('a,b\n1,"x\ny"\n3,4\n', [remove(3)]), "a,b\n3,4\n")
})

test("of several edits of one value the last wins", async (t) => {
  const { edited } = await setup(t)
  assert.equal(await edited("a,b\n1,2\n", [update(2, "a", "x"), update(2, "b", "z"), update(2, "a", "y")]), "a,b\ny,z\n")
})

test("a field the header does not have becomes a new last column", async (t) => {
  const { edited } = await setup(t)
  assert.equal(
    await edited("# c\r\na,b\r\n1,2\r\n\r\n3,4\r\n5,6", [update(5, "headsign", "Main, St"), update(6, "color", "FFF")]),
    '# c\r\na,b,color,headsign\r\n1,2,,\r\n\r\n3,4,,"Main, St"\r\n5,6,FFF,',
  )
  // The header's own names are read as the validation reads them.
  assert.equal(await edited('"a" , b\n1,2\n', [update(2, "a", "x"), update(2, "b", "y")]), '"a" , b\nx,y\n')
})

test("a quote inside a value opens nothing, and an open quote reaches the end of the file", async (t) => {
  const { edited } = await setup(t)
  assert.equal(await edited('a,b\n5" pipe,2\n3,4\n', [update(3, "b", "9")]), 'a,b\n5" pipe,2\n3,9\n')
  assert.equal(await edited('a,b\n1,"open\n3,4\n5,6\n', [update(2, "a", "x")]).catch((error) => error.message), "No record ends on line 2: the file changed since it was validated.")
})

test("bytes that are not UTF-8 go through unchanged", async (t) => {
  const { edited } = await setup(t)
  const bytes = (text) => Buffer.from(text, "latin1")
  assert.deepEqual(await edited(bytes("a,b\nCaf\xe9,\xff\xfe\n1,2\n"), [update(2, "b", "é"), update(3, "a", "9")]), bytes("a,b\nCaf\xe9,\xc3\xa9\n9,2\n"))
})

test("a file longer than the read chunk is edited where its records are, wherever a chunk ends", async (t) => {
  const { edited } = await setup(t)
  // Records with line breaks in quotes, over several MiB: chunk ends fall inside values, quotes and CRLFs.
  const record = (i, name = `n${i}`) => `${i},"${name}\r\n""q"" ${"x".repeat(i % 97)}",é\r\n`
  const rows = Array.from({ length: 60_000 }, (_, i) => record(i))
  const edits = [3, 20_001, 59_999].map((i) => update(1 + 2 * (i + 1), "id", `new${i}`))
  const expected = rows.map((row, i) => ([3, 20_001, 59_999].includes(i) ? row.replace(/^\d+/, `new${i}`) : row))
  assert.equal(await edited(`id,name,x\r\n${rows.join("")}`, edits), `id,name,x\r\n${expected.join("")}`)
})

test("an edit that does not fit the file fails, and an existing file is never overwritten", async (t) => {
  const { root, edited, editCsvFile } = await setup(t)
  await assert.rejects(edited("a,b\n1,2\n", [update(9, "a", "x")]), /No record ends on line 9/)
  await assert.rejects(edited("a,b\n1\n", [update(2, "b", "x")]), /Line 2 has no value for b/)
  const [source, target] = [path.join(root, "source.txt"), path.join(root, "target.txt")]
  await writeFile(source, "a\n1\n")
  await writeFile(target, "keep")
  await assert.rejects(editCsvFile(source, target, []), { code: "EEXIST" })
  assert.equal(await readFile(target, "utf8"), "keep")
})
