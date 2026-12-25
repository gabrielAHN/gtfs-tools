// `gtfs-tools validate` with a fake DuckDB: usage, --date, sources (zip, directory, remote), the statements
// it gets from gtfs_validate_sql and runs one by one from a script, the private work directory DuckDB
// spills into, the three output formats, exit codes, cleanup of the private temporary directories and the
// guidance for an extension without gtfs_validate_sql or out of memory; --fixes, and the copy --fix writes and
// validates. The real extension is exercised by validate.integration.test.mjs.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"

const USAGE = "gtfs-tools validate <feed.zip|directory|https://…|s3://…|r2://…>"

const run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }))
  })

// A fake DuckDB CLI, run twice per validation. The first run (kind "statements") gets the statement list
// with `-c "... FROM gtfs_validate_sql('<dir>', '<date>') ..."`; it records the files of that directory
// (read while it runs) and prints FAKE_STATEMENTS_STDOUT / FAKE_STATEMENTS_STDERR, exiting
// FAKE_STATEMENTS_EXIT. The second (kind "run") gets a script file with `-f`; it records the script and
// prints FAKE_DUCKDB_STDOUT / FAKE_DUCKDB_STDERR, exiting FAKE_DUCKDB_EXIT; when the script asks for the
// fixes, it prints FAKE_FIXES_STDOUT instead. Each run appends one JSON line
// to FAKE_DUCKDB_LOG with its argv, stdin, its temp_directory setting and the mode of that setting's parent
// (the private work directory) while it runs.
const FAKE_DUCKDB = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
const argv = process.argv.slice(2)
let stdin = ""
try { stdin = readFileSync(0, "utf8") } catch {}
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const unquote = (text) => text.replaceAll("''", "'")
const sql = option("-c") ?? ""
const scriptPath = option("-f")
let script
if (scriptPath) { try { script = readFileSync(scriptPath, "utf8") } catch (error) { script = String(error) } }
const kind = /FROM gtfs_validate_sql\\(/.test(sql) ? "statements" : scriptPath ? "run" : "other"
const match = /gtfs_validate_sql\\('((?:[^']|'')*)', '((?:[^']|'')*)'\\)/.exec(sql)
const directory = match ? unquote(match[1]) : undefined
const date = match ? unquote(match[2]) : undefined
let files
let mode
if (directory) {
  try {
    files = Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(directory + "/" + name, "utf8")]))
    mode = statSync(directory).mode & 0o777
  } catch (error) { files = String(error) }
}
const temp = /^SET temp_directory = '((?:[^']|'')*)';$/m.exec(kind === "run" ? script : sql)
const tempDirectory = temp ? unquote(temp[1]) : undefined
let workMode
if (tempDirectory) { try { workMode = statSync(path.dirname(tempDirectory)).mode & 0o777 } catch {} }
appendFileSync(process.env.FAKE_DUCKDB_LOG, JSON.stringify({ kind, argv, stdin, sql, script, scriptPath, directory, date, files, mode, tempDirectory, workMode, pid: process.pid }) + "\\n")
const prefix = kind === "statements" ? "FAKE_STATEMENTS" : "FAKE_DUCKDB"
// FAKE_CREATE ([what, path]): the run that asks for the fixes creates something at that path first, as another process
// could while the feed validates. what: file, dir or dirfile (a directory with a file in it).
if (kind === "run" && process.env.FAKE_CREATE && script.includes("FROM gtfs_validation_fixes()")) {
  const [what, target] = JSON.parse(process.env.FAKE_CREATE)
  if (what === "file") writeFileSync(target, "PRECIOUS")
  else { mkdirSync(target); if (what === "dirfile") writeFileSync(target + "/PRECIOUS", "x") }
}
// FAKE_FAIL_FOR: the listing of the statements of a directory with that name fails.
const failing = kind === "statements" && directory && path.basename(directory) === process.env.FAKE_FAIL_FOR
// FAKE_DUCKDB_HANG: the run of the statements goes on until killed, as a long validation would; "copy": only the one of
// the fixed copy, which does not ask for the fixes.
const hang = process.env.FAKE_DUCKDB_HANG
if (kind === "run" && hang && !(hang === "copy" && script.includes("FROM gtfs_validation_fixes()"))) setInterval(() => {}, 1000)
else {
const read = (name) => (process.env[name] ? readFileSync(process.env[name], "utf8") : "")
process.stdout.write(read(kind === "run" && script.includes("FROM gtfs_validation_fixes()") ? "FAKE_FIXES_STDOUT" : prefix + "_STDOUT"))
// Not process.exit(): it can cut a large write to a pipe short.
process.exitCode = failing ? 1 : Number(process.env[prefix + "_EXIT"] || 0)
// FAKE_DUCKDB_SIGNAL / FAKE_STATEMENTS_SIGNAL: the run of the statements / the listing dies by this signal,
// as when the system stops it, once its stderr is written.
const signal = process.env[prefix + "_SIGNAL"]
process.stderr.write(failing ? "boom\\n" : read(prefix + "_STDERR"), () => { if (signal) process.kill(process.pid, signal) })
}
`

// Loaded into the CLI before its own modules (NODE_OPTIONS=--require). FAKE_NO_LINKS: hard links fail, as on a FAT disk.
// FAKE_DISK_FULL (such a path too): the disk is full once a part of the file at that path is written.
// FAKE_INTERRUPT (a path without links, as the CLI sees its directory): Ctrl-C, or the signal FAKE_SIGNAL, as soon as
// the CLI has made the file or directory at that path.
const HOOK = `
const fs = require("node:fs")
const interruptAfter = (target) => {
  if (String(target) !== process.env.FAKE_INTERRUPT) return
  process.kill(process.pid, process.env.FAKE_SIGNAL ?? "SIGINT")
  // An async caller goes on once the signal has been handled; a sync one cannot wait.
  return new Promise((resolve) => setTimeout(resolve, 200))
}
if (process.env.FAKE_NO_LINKS) fs.promises.link = async () => { throw Object.assign(new Error("ENOTSUP: operation not supported, link"), { code: "ENOTSUP" }) }
for (const name of ["openSync", "mkdirSync"]) {
  const make = fs[name]
  fs[name] = (target, ...rest) => { const made = make(target, ...rest); interruptAfter(target); return made }
}
for (const name of ["mkdir", "open"]) {
  const make = fs.promises[name]
  fs.promises[name] = async (target, ...rest) => { const made = await make(target, ...rest); await interruptAfter(target); return made }
}
const { createWriteStream } = fs
fs.createWriteStream = (target, ...rest) => {
  const stream = createWriteStream(target, ...rest)
  if (String(target) === process.env.FAKE_DISK_FULL) {
    stream._write = (chunk, _encoding, done) => {
      fs.writeSync(stream.fd, chunk.subarray(0, chunk.length >> 1))
      done(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }))
    }
  }
  return stream
}
// copyFile makes its target at once and fills it bit by bit: the Ctrl-C comes with half of it written.
const { copyFile } = fs.promises
fs.promises.copyFile = async (from, to, flags) => {
  if (String(to) !== process.env.FAKE_INTERRUPT) return copyFile(from, to, flags)
  const data = fs.readFileSync(from)
  fs.writeFileSync(to, data.subarray(0, data.length >> 1), { flag: flags ? "wx" : "w" })
  await interruptAfter(to)
}
require("node:module").syncBuiltinESMExports()
`

// Rows as DuckDB 2.0's -json mode prints them: one row per line, the brackets on the first and last.
const duckDbJson = (rows) => `[${rows.map((row) => JSON.stringify(row)).join(",\n")}]\n`

// What gtfs_validate_sql returns by default: a few statements, the last one returning the summary.
const STATEMENTS = [
  { step: 1, section: "schema", file: null, sql: "CREATE OR REPLACE TEMP TABLE gtfs_validation_state (validation_date DATE, directory VARCHAR);" },
  { step: 2, section: "load", file: "stops.txt", sql: "INSERT INTO gtfs_validation_state VALUES (DATE '2026-03-01', '/feed');" },
  { step: 3, section: "finish", file: null, sql: "SELECT * FROM gtfs_validation_summary();" },
]

let bundlePromise
// One bundle per test file run.
const bundle = () => {
  bundlePromise ??= (async () => {
    const packageRoot = path.resolve(await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-validate-bundle-")))
    await mkdir(path.join(packageRoot, "dist"), { recursive: true })
    await build({
      entryPoints: [new URL("../src/index.ts", import.meta.url).pathname],
      outfile: path.join(packageRoot, "dist", "index.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node18",
    })
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@gabrielahn/gtfs-tools", version: "0.0.0-test", type: "module" }))
    return packageRoot
  })()
  return bundlePromise
}
test.after(async () => {
  if (bundlePromise) await rm(await bundlePromise, { recursive: true, force: true })
})

const setup = async (t) => {
  const packageRoot = await bundle()
  const root = path.resolve(await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-validate-command-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = path.join(root, "home")
  const tmp = path.join(root, "t")
  await mkdir(home, { recursive: true })
  await mkdir(tmp)
  const fake = path.join(root, "fake-duckdb.mjs")
  await writeFile(fake, FAKE_DUCKDB)
  await chmod(fake, 0o755)
  const log = path.join(root, "duckdb-log.jsonl")
  const stdoutFile = path.join(root, "duckdb-stdout.txt")
  const stderrFile = path.join(root, "duckdb-stderr.txt")
  const statementsStdoutFile = path.join(root, "statements-stdout.txt")
  const statementsStderrFile = path.join(root, "statements-stderr.txt")
  const env = { ...process.env, HOME: home, TMPDIR: tmp, DUCKDB_BIN: fake, FAKE_DUCKDB_LOG: log }
  delete env.AI_AGENT
  // The fake DuckDB answers every process the same way, so these runs install gtfs from the community repository
  // (INSTALL in the startup args) rather than the pinned build, whose download extension-source and pinned-gtfs
  // tests cover.
  env.GTFS_EXTENSION_REPOSITORY = "community"
  // The memory and thread defaults must not come from the developer's shell; tests that need a value pass it.
  delete env.GTFS_VIZ_DUCKDB_MEMORY_LIMIT
  delete env.GTFS_VIZ_DUCKDB_THREADS
  // A trailing object argument overrides environment variables for that run.
  const cli = (...args) => {
    const overrides = typeof args.at(-1) === "object" ? args.pop() : {}
    return run(process.execPath, [path.join(packageRoot, "dist", "index.js"), ...args], { env: { ...env, ...overrides }, cwd: root })
  }
  // What the fake DuckDB prints. The statements query answers `statements`, after the `fixable` codes if given; the
  // run of the statements prints the summary array, then the notices array (as `-json` does). A run that asks for
  // the fixes prints `before`: its summary, then its fixes.
  const respond = async ({ summary = [], notices = [], fixable, before, stdout, stderr = "", exit = 0, signal = "", statementsSignal = "", statements = STATEMENTS, statementsStderr = "", statementsExit = 0 } = {}) => {
    env.FAKE_DUCKDB_SIGNAL = signal
    env.FAKE_STATEMENTS_SIGNAL = statementsSignal
    await writeFile(stdoutFile, stdout ?? `${JSON.stringify(summary)}\n${JSON.stringify(notices)}\n`)
    await writeFile(stderrFile, stderr)
    const codes = fixable ? duckDbJson(fixable.map((code) => ({ fixable_code: code }))) : ""
    await writeFile(statementsStdoutFile, statementsExit ? "" : codes + duckDbJson(statements))
    env.FAKE_FIXES_STDOUT = path.join(root, "fixes-stdout.txt")
    await writeFile(env.FAKE_FIXES_STDOUT, before ? `${JSON.stringify(before.summary)}\n${JSON.stringify(before.fixes)}\n` : "")
    await writeFile(statementsStderrFile, statementsStderr)
    env.FAKE_DUCKDB_STDOUT = stdoutFile
    env.FAKE_DUCKDB_STDERR = stderrFile
    env.FAKE_DUCKDB_EXIT = String(exit)
    env.FAKE_STATEMENTS_STDOUT = statementsStdoutFile
    env.FAKE_STATEMENTS_STDERR = statementsStderrFile
    env.FAKE_STATEMENTS_EXIT = String(statementsExit)
  }
  const invocations = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  // The statement-list queries and the runs of the statements, in order.
  const queries = async () => (await invocations()).filter((invocation) => invocation.kind === "statements")
  const runs = async () => (await invocations()).filter((invocation) => invocation.kind === "run")
  // The CLI as a child process the test can signal; `exited` resolves to { code, signal }.
  const start = (...args) => {
    const overrides = typeof args.at(-1) === "object" ? args.pop() : {}
    const child = spawn(process.execPath, [path.join(packageRoot, "dist", "index.js"), ...args], { env: { ...env, FAKE_DUCKDB_HANG: "1", ...overrides }, cwd: root, stdio: "ignore" })
    const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })))
    return { child, exited }
  }
  return { root, home, tmp, cli, start, respond, invocations, queries, runs, dataRoot: path.join(home, ".gtfs-viz-cli") }
}

const SUMMARY = [
  { severity: "ERROR", code: "foreign_key_violation", total_notices: 2 },
  { severity: "ERROR", code: "missing_required_field", total_notices: 1 },
  { severity: "WARNING", code: "missing_recommended_file", total_notices: 1 },
  { severity: "INFO", code: "unknown_column", total_notices: 3 },
]
const notice = (code, severity, filename, csvRowNumber, extra = {}) => ({
  code,
  severity,
  filename,
  csv_row_number: csvRowNumber,
  notice: JSON.stringify({ ...(csvRowNumber === null ? {} : { csvRowNumber }), ...(filename === null ? {} : { filename }), ...extra }),
})
// Deliberately not in the report's order: the CLI orders each code's notices by filename, then row.
const NOTICES = [
  notice("unknown_column", "INFO", "trips.txt", 1, { fieldName: "b" }),
  notice("foreign_key_violation", "ERROR", "trips.txt", 3, { fieldName: "route_id", fieldValue: "R9", childFilename: "trips.txt" }),
  notice("unknown_column", "INFO", "stops.txt", 1, { fieldName: "z" }),
  notice("foreign_key_violation", "ERROR", "stop_times.txt", 12, { fieldName: "stop_id", fieldValue: "S9" }),
  notice("missing_required_field", "ERROR", "stops.txt", 4, { fieldName: "stop_name" }),
  notice("missing_recommended_file", "WARNING", "shapes.txt", null),
  notice("unknown_column", "INFO", "routes.txt", 1, { fieldName: "a" }),
]

const writeFeedDirectory = async (directory) => {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "stops.txt"), "stop_id,stop_name,stop_lat,stop_lon\nS1,One,40.0,-73.0\n")
  await writeFile(path.join(directory, "routes.txt"), "route_id,route_short_name,route_long_name,route_type\nR1,1,Main,3\n")
}

const cmdsOf = (argv) => argv.flatMap((value, index) => (argv[index - 1] === "-cmd" ? [value] : []))
const sessionSettings = (sql) => sql.split("\n").filter((line) => line.startsWith("SET "))

test("a directory source gets its statements from gtfs_validate_sql, then runs them in a second in-memory DuckDB", async (t) => {
  const env = await setup(t)
  // A quote in the path must reach the statements query as a correctly quoted SQL string.
  const feed = path.join(env.root, "it's feed")
  await writeFeedDirectory(feed)
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const result = await env.cli("validate", feed, "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  const invocations = await env.invocations()
  assert.deepEqual(invocations.map(({ kind }) => kind), ["statements", "run"], "two DuckDB processes")
  const [query, runStatements] = invocations
  assert.deepEqual(Object.keys(query.files), ["routes.txt", "stops.txt"], "the directory itself is validated")
  assert.equal(query.directory, feed)
  assert.equal(query.date, "2026-03-01")
  assert.ok(query.sql.includes(`SELECT step, section, file, sql FROM gtfs_validate_sql('${feed.replaceAll("'", "''")}', '2026-03-01') ORDER BY step;`), query.sql)
  // The statement list is all the first process does: no validation, no notices.
  assert.doesNotMatch(query.sql, /PRAGMA gtfs_validate|gtfs_validation_notices|gtfs_validation_summary/)
  for (const { argv } of invocations) {
    assert.ok(argv.includes(":memory:"), argv.join(" "))
    assert.ok(argv.includes("-json"), argv.join(" "))
    assert.ok(argv.includes("-bail"), argv.join(" "))
    assert.deepEqual(cmdsOf(argv), ["INSTALL gtfs FROM community", "LOAD gtfs"])
  }
  assert.deepEqual(query.argv.slice(query.argv.indexOf("-c") - 1, query.argv.indexOf("-c")), [":memory:"])
  // The second process reads a script file: same session settings, then the statements.
  assert.deepEqual(runStatements.argv.slice(runStatements.argv.indexOf("-f") - 1, runStatements.argv.indexOf("-f")), [":memory:"])
  assert.ok(!runStatements.argv.includes("-c"), runStatements.argv.join(" "))
  assert.deepEqual(sessionSettings(runStatements.script), sessionSettings(query.sql))
  assert.match(sessionSettings(query.sql).join("\n"), /^SET threads = \d+;\nSET preserve_insertion_order = false;\nSET temp_directory = '[^']+';$/)
  for (const { sql } of STATEMENTS) assert.ok(runStatements.script.includes(sql), sql)
  // The table prints only the summary, so it does not fetch the notices; json and csv do, after the last statement.
  assert.doesNotMatch(runStatements.script, /gtfs_validation_notices/)
  for (const format of ["json", "csv"]) {
    await env.cli("validate", feed, "--date", "2026-03-01", "--format", format)
    const { script } = (await env.runs()).at(-1)
    assert.match(script, /SELECT code, severity, filename, csv_row_number, notice(::VARCHAR AS notice)? FROM gtfs_validation_notices/)
    assert.ok(script.indexOf(STATEMENTS.at(-1).sql) < script.indexOf("FROM gtfs_validation_notices"), script)
  }
})

test("GTFS_EXTENSION_REPOSITORY selects where gtfs installs from", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond()
  const result = await env.cli("validate", feed, { GTFS_EXTENSION_REPOSITORY: "http://127.0.0.1:9/repo" })
  assert.equal(result.code, 0, result.stderr)
  const invocations = await env.invocations()
  assert.equal(invocations.length, 2)
  for (const { argv } of invocations) assert.deepEqual(cmdsOf(argv), ["INSTALL gtfs FROM 'http://127.0.0.1:9/repo'", "LOAD gtfs"])
})

test("the table format names the source and date, lists the summary and counts notices", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const result = await env.cli("validate", feed, "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  const lines = result.stdout.trimEnd().split("\n")
  assert.equal(lines[0], "Validated feed for 2026-03-01 with the gtfs DuckDB extension")
  assert.deepEqual(lines.slice(1, -1).filter((line) => line.trim()).map((line) => line.trim().split(/\s+/)), [
    ["severity", "code", "notices"],
    ["─".repeat("severity".length), "─".repeat("missing_recommended_file".length), "─".repeat("notices".length)],
    ["ERROR", "foreign_key_violation", "2"],
    ["ERROR", "missing_required_field", "1"],
    ["WARNING", "missing_recommended_file", "1"],
    ["INFO", "unknown_column", "3"],
  ])
  assert.equal(lines.at(-1), "3 errors, 1 warning, 3 infos")
})

test("warnings and infos alone exit 0", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond({ summary: SUMMARY.filter((row) => row.severity !== "ERROR"), notices: NOTICES.filter((row) => row.severity !== "ERROR") })
  const result = await env.cli("validate", feed, "--date", "2026-03-01")
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout.trimEnd().split("\n").at(-1), "0 errors, 1 warning, 3 infos")
})

test("a feed with no notices exits 0 and names the files the rules cover", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond()
  const result = await env.cli("validate", feed, "--date", "2026-03-01")
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /passed the validated rules/)
  for (const file of ["stops.txt", "pathways.txt", "routes.txt", "trips.txt", "stop_times.txt", "shapes.txt", "calendar.txt", "calendar_dates.txt"]) {
    assert.ok(result.stdout.includes(file), `${file} missing from:\n${result.stdout}`)
  }
  assert.doesNotMatch(result.stdout, /severity\s+code/)
  assert.equal(result.stdout.trimEnd().split("\n").at(-1), "0 errors, 0 warnings, 0 infos")
})

test("--date must be a real YYYY-MM-DD date and defaults to today in local time", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond()
  for (const date of ["2026-02-30", "2026-13-01", "2026-1-5", "20260105", "yesterday", "2026-02-29", "0000-00-00"]) {
    const result = await env.cli("validate", feed, "--date", date)
    assert.equal(result.code, 2, `${date}: ${result.stderr}`)
    assert.match(result.stderr, /--date/, date)
  }
  const missing = await env.cli("validate", feed, "--date")
  assert.equal(missing.code, 2, missing.stderr)
  assert.deepEqual(await env.invocations(), [], "no DuckDB run for a bad date")
  const leap = await env.cli("validate", feed, "--date", "2028-02-29")
  assert.equal(leap.code, 0, leap.stderr)
  assert.equal((await env.queries())[0].date, "2028-02-29")
  // The default is the local date: UTC-12 and UTC+14 are 26 hours apart, so they never share a date
  // and at least one of them differs from the UTC date.
  for (const [zone, offsetHours] of [["Etc/GMT+12", -12], ["Etc/GMT-14", 14]]) {
    const localDate = () => new Date(Date.now() + offsetHours * 3600 * 1000).toISOString().slice(0, 10)
    const before = localDate()
    const local = await env.cli("validate", feed, { TZ: zone })
    const after = localDate()
    assert.equal(local.code, 0, local.stderr)
    const { date, sql } = (await env.queries()).at(-1)
    assert.ok(date === before || date === after, `${zone}: ${sql}`)
    assert.ok(local.stdout.startsWith(`Validated feed for ${date} `), local.stdout)
  }
})

test("--format json prints one report.json-shaped document with every notice of each code", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  // More notices than MobilityData's sample cap of 100 per code: none are dropped.
  const many = Array.from({ length: 120 }, (_, index) => notice("unknown_column", "INFO", "stops.txt", 120 - index, { fieldName: `c${index}` }))
  await env.respond({ summary: [...SUMMARY.slice(0, 3), { severity: "INFO", code: "unknown_column", total_notices: 123 }], notices: [...NOTICES, ...many] })
  const result = await env.cli("validate", feed, "--date", "2026-03-01", "--format", "json")
  assert.equal(result.code, 1, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(report), ["summary", "notices"])
  assert.deepEqual(report.summary, {
    validator: "gtfs DuckDB extension",
    dateForValidation: "2026-03-01",
    gtfsInput: "feed",
    counts: { errors: 3, warnings: 1, infos: 123 },
  })
  assert.deepEqual(report.notices.map(({ code, severity, totalNotices }) => [code, severity, totalNotices]), [
    ["foreign_key_violation", "ERROR", 2],
    ["missing_required_field", "ERROR", 1],
    ["missing_recommended_file", "WARNING", 1],
    ["unknown_column", "INFO", 123],
  ])
  assert.deepEqual(report.notices[0].sampleNotices, [
    { csvRowNumber: 12, filename: "stop_times.txt", fieldName: "stop_id", fieldValue: "S9" },
    { csvRowNumber: 3, filename: "trips.txt", fieldName: "route_id", fieldValue: "R9", childFilename: "trips.txt" },
  ])
  assert.deepEqual(report.notices[2].sampleNotices, [{ filename: "shapes.txt" }])
  const unknown = report.notices[3].sampleNotices
  assert.equal(unknown.length, 123)
  // By filename, then csv row number (numerically).
  assert.deepEqual(unknown.slice(0, 3).map((n) => [n.filename, n.csvRowNumber]), [["routes.txt", 1], ["stops.txt", 1], ["stops.txt", 1]])
  const stops = unknown.filter((n) => n.filename === "stops.txt").map((n) => n.csvRowNumber)
  assert.deepEqual(stops, [...stops].sort((a, b) => a - b))
  assert.equal(unknown.at(-1).filename, "trips.txt")
})

test("--format csv prints one RFC 4180 row per notice", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond({
    summary: [{ severity: "ERROR", code: "foreign_key_violation", total_notices: 2 }, { severity: "WARNING", code: "missing_recommended_file", total_notices: 1 }],
    notices: [
      notice("foreign_key_violation", "ERROR", "trips.txt", 3, { fieldValue: 'say "hi", then\nleave' }),
      notice("missing_recommended_file", "WARNING", null, null),
      notice("foreign_key_violation", "ERROR", "stops.txt", 10),
    ],
  })
  const result = await env.cli("validate", feed, "--format", "csv")
  assert.equal(result.code, 1, result.stderr)
  const quoted = (text) => `"${text.replaceAll('"', '""')}"`
  assert.equal(
    result.stdout,
    [
      "code,severity,filename,csv_row_number,notice",
      `foreign_key_violation,ERROR,stops.txt,10,${quoted('{"csvRowNumber":10,"filename":"stops.txt"}')}`,
      `foreign_key_violation,ERROR,trips.txt,3,${quoted(JSON.stringify({ csvRowNumber: 3, filename: "trips.txt", fieldValue: 'say "hi", then\nleave' }))}`,
      "missing_recommended_file,WARNING,,,{}",
      "",
    ].join("\r\n"),
  )
})

test("--format csv with no notices prints only the header and exits 0", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond()
  const result = await env.cli("validate", feed, "--format", "csv")
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, "code,severity,filename,csv_row_number,notice\r\n")
  const json = await env.cli("validate", feed, "--format", "json", "--date", "2026-03-01")
  assert.equal(json.code, 0, json.stderr)
  assert.deepEqual(JSON.parse(json.stdout), {
    summary: { validator: "gtfs DuckDB extension", dateForValidation: "2026-03-01", gtfsInput: "feed", counts: { errors: 0, warnings: 0, infos: 0 } },
    notices: [],
  })
})

test("an extension without gtfs_validate_sql exits 2 with update guidance and never updates it itself", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  // What DuckDB says with the community release 1.0.2, which has neither gtfs_validate_sql nor the pragma.
  await env.respond({ statementsStderr: 'Catalog Error: Table Function with name gtfs_validate_sql does not exist!\nDid you mean "gtfs_import"?\n', statementsExit: 1 })
  const community = await env.cli("validate", zipPath)
  assert.equal(community.code, 2, community.stderr)
  assert.equal(community.stdout, "")
  assert.ok(community.stderr.startsWith("Validation failed: feed.zip\n"), community.stderr)
  assert.match(community.stderr, /gtfs extension 1\.1\.0 or later/)
  assert.match(community.stderr, /gtfs_validate_sql/)
  assert.ok(community.stderr.includes('duckdb -c "UPDATE EXTENSIONS (gtfs)"'), community.stderr)
  assert.match(community.stderr, /never run automatically/)
  const custom = await env.cli("validate", zipPath, { GTFS_EXTENSION_REPOSITORY: "http://127.0.0.1:9/repo" })
  assert.equal(custom.code, 2, custom.stderr)
  assert.match(custom.stderr, /gtfs extension 1\.1\.0 or later/)
  assert.ok(custom.stderr.includes("http://127.0.0.1:9/repo"), custom.stderr)
  const invocations = await env.invocations()
  assert.deepEqual(invocations.map(({ kind }) => kind), ["statements", "statements"], "one statement query per validation, nothing more")
  for (const { argv } of invocations) assert.doesNotMatch(argv.join("\n"), /UPDATE EXTENSIONS|FORCE INSTALL/)
  assert.deepEqual(await readdir(env.tmp), [])
})

const VALIDATED_FILES = ["stops.txt", "pathways.txt", "routes.txt", "trips.txt", "stop_times.txt", "shapes.txt", "calendar.txt", "calendar_dates.txt"]

// A zip holding `entries` ({ "<path in zip>": "<content>" }).
const makeZip = async (root, name, entries) => {
  const staging = await mkdtemp(path.join(root, "zip-staging-"))
  for (const [entry, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(staging, entry)), { recursive: true })
    await writeFile(path.join(staging, entry), content)
  }
  const zipPath = path.join(root, name)
  const zipped = await run("zip", ["-q", "-r", zipPath, ...Object.keys(entries)], { cwd: staging })
  assert.equal(zipped.code, 0, zipped.stderr)
  await rm(staging, { recursive: true, force: true })
  return zipPath
}

test("a zip is validated from a private temporary directory holding only the 8 files, removed afterwards", async (t) => {
  const env = await setup(t)
  const entries = Object.fromEntries(VALIDATED_FILES.map((file) => [file, `${file} content\n`]))
  Object.assign(entries, { "agency.txt": "agency\n", "feed_info.txt": "feed\n", "notes/readme.md": "x\n", "stops.txt.bak": "old\n" })
  const zipPath = await makeZip(env.root, "my feed.zip", entries)
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const result = await env.cli("validate", zipPath, "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.stderr, "")
  assert.ok(result.stdout.startsWith("Validated my feed.zip for 2026-03-01 "), result.stdout)
  const [{ directory, files, mode }] = await env.queries()
  assert.equal(path.dirname(directory), env.tmp, "a new directory in the system temporary directory")
  assert.equal(mode, 0o700, "private")
  assert.deepEqual(Object.keys(files).sort(), [...VALIDATED_FILES].sort())
  for (const file of VALIDATED_FILES) assert.equal(files[file], `${file} content\n`, file)
  assert.deepEqual(await readdir(env.tmp), [], "the temporary directory is removed")
  assert.equal(await readdir(path.join(env.dataRoot, "current")).catch((error) => error.code), "ENOENT", "no current dataset")
})

// A zip written byte by byte (stored, not compressed), for entry names the zip tool will not write:
// duplicates, "../" and "/" paths. `entries` is a list of [name, content].
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (bytes) => {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const writeRawZip = async (root, name, entries) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [entry, content] of entries) {
    const nameBytes = Buffer.from(entry)
    const data = Buffer.from(content)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x21, 12)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc32(data), 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(header, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += header.length + nameBytes.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  const zipPath = path.join(root, name)
  await writeFile(zipPath, Buffer.concat([...locals, directory, end]))
  return zipPath
}

test("a zip is read as the official validator reads it: root entries only, names compared without case", async (t) => {
  const env = await setup(t)
  const zipPath = await writeRawZip(env.root, "layout.zip", [
    ["old/stops.txt", "decoy in a folder\n"],
    ["stops.txt", "root stops\n"],
    ["Routes.txt", "routes in another case\n"],
    ["../trips.txt", "outside\n"],
    ["/abs/stop_times.txt", "absolute\n"],
    ["*/shapes.txt", "a wildcard folder\n"],
    ["[a]/calendar.txt", "a pattern folder\n"],
    ["calendar_dates.txt", "root dates\n"],
  ])
  await env.respond()
  const result = await env.cli("validate", zipPath)
  assert.equal(result.code, 1, "invalid_input_files_in_subfolder is an ERROR")
  const [{ files }] = await env.queries()
  assert.deepEqual(files, { "calendar_dates.txt": "root dates\n", "routes.txt": "routes in another case\n", "stops.txt": "root stops\n" })
  assert.equal(
    result.stderr,
    "Not validated, in a folder of the zip (the official validator reads only its root and reports invalid_input_files_in_subfolder): old/stops.txt, ../trips.txt, /abs/stop_times.txt, */shapes.txt, [a]/calendar.txt\n",
  )
  assert.match(result.stdout, /\nERROR\s+invalid_input_files_in_subfolder\s+1\n/)
  assert.deepEqual(await readdir(env.tmp), [])
})

test("of root entries equal without case, the first in zip order is validated, as the official validator does", async (t) => {
  const env = await setup(t)
  const zipPath = await writeRawZip(env.root, "case.zip", [
    ["Stops.txt", "first\n"],
    ["routes.txt", "routes\n"],
    ["stops.txt", "second\n"],
    ["STOPS.TXT", "third\n"],
  ])
  await env.respond()
  const result = await env.cli("validate", zipPath)
  assert.equal(result.code, 0, result.stderr)
  const [{ files }] = await env.queries()
  assert.deepEqual(files, { "routes.txt": "routes\n", "stops.txt": "first\n" })
  assert.equal(
    result.stderr,
    "Not validated, an earlier entry has the same name without case (the official validator reads the first): stops.txt, STOPS.TXT\n",
  )
})

test("a GTFS file in a folder of a zip is reported as the official validator's invalid_input_files_in_subfolder ERROR", async (t) => {
  const env = await setup(t)
  const zipPath = await writeRawZip(env.root, "folder.zip", [
    ["stops.txt", "stop_id\nS1\n"],
    ["old/", ""],
    ["old/agency.txt", "agency\n"],
    ["__MACOSX/._stops.txt", "resource fork\n"],
  ])
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const json = await env.cli("validate", zipPath, "--format", "json")
  assert.equal(json.code, 1, json.stderr)
  const report = JSON.parse(json.stdout)
  assert.deepEqual(
    report.notices.map((entry) => entry.code),
    ["foreign_key_violation", "invalid_input_files_in_subfolder", "missing_required_field", "missing_recommended_file", "unknown_column"],
  )
  assert.deepEqual(report.notices[1], { code: "invalid_input_files_in_subfolder", severity: "ERROR", totalNotices: 1, sampleNotices: [{}] })
  assert.equal(report.summary.counts.errors, 4)
  assert.equal(
    json.stderr,
    "Not validated, in a folder of the zip (the official validator reads only its root and reports invalid_input_files_in_subfolder): old/agency.txt\n",
  )
  const csv = await env.cli("validate", zipPath, "--format", "csv")
  assert.ok(csv.stdout.includes("\r\ninvalid_input_files_in_subfolder,ERROR,,,{}\r\n"), csv.stdout)
  // Only GTFS file names count, compared with case, as in GtfsInput.containsGtfsFileInSubfolder.
  const other = await writeRawZip(env.root, "other.zip", [
    ["stops.txt", "stop_id\nS1\n"],
    ["docs/Stops.txt", "x\n"],
    ["docs/readme.txt", "x\n"],
    ["stops.txt/", ""],
  ])
  await env.respond()
  const clean = await env.cli("validate", other)
  assert.equal(clean.code, 0, clean.stderr)
  assert.equal(clean.stderr, "")
})

test("a directory whose path has *, ? or [ is validated through links, so DuckDB never reads it as a pattern", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed[1]")
  await writeFeedDirectory(feed)
  // DuckDB would read feed[1]/stops.txt as a pattern matching feed1/stops.txt.
  await mkdir(path.join(env.root, "feed1"))
  await writeFile(path.join(env.root, "feed1", "stops.txt"), "stop_id\nDECOY\n")
  await env.respond()
  const result = await env.cli("validate", feed)
  assert.equal(result.code, 0, result.stderr)
  const [{ directory, files }] = await env.queries()
  assert.equal(path.dirname(directory), env.tmp)
  assert.equal(files["stops.txt"], "stop_id,stop_name,stop_lat,stop_lon\nS1,One,40.0,-73.0\n")
  assert.deepEqual(await readdir(env.tmp), [])
  // A temporary directory with such a character is refused, not validated.
  const patternTmp = path.join(env.root, "tmp*")
  await mkdir(patternTmp)
  const refused = await env.cli("validate", feed, { TMPDIR: patternTmp })
  assert.equal(refused.code, 2)
  assert.match(refused.stderr, /has \*, \? or \[, which DuckDB reads as a file pattern: set TMPDIR to a directory without them\.\n$/)
  assert.deepEqual(await readdir(patternTmp), [])
  assert.equal((await env.invocations()).length, 2, "DuckDB ran for the first validation only")
})

test("a zip whose path has *, ? or [ is read through a link with a plain name, so unzip never reads it as a pattern", async (t) => {
  const env = await setup(t)
  // unzip reads feed[1].zip as a pattern matching feed1.zip, and feed*.zip and feed?.zip as patterns
  // matching themselves and feed1.zip, which it would read in turn. A \\ only escapes the next character,
  // so feed\\1.zip is read as it is.
  await writeRawZip(env.root, "feed1.zip", [
    ["stops.txt", "stop_id\nDECOY\n"],
    ["routes.txt", "route_id\nDECOY\n"],
  ])
  for (const name of ["feed[1].zip", "feed*.zip", "feed?.zip", "feed\\1.zip"]) {
    const zipPath = await writeRawZip(env.root, name, [["stops.txt", "stop_id\nS1\n"]])
    await env.respond()
    const result = await env.cli("validate", zipPath)
    assert.equal(result.code, 0, `${name}: ${result.stderr}`)
    assert.equal(result.stderr, "", name)
    assert.deepEqual((await env.queries()).at(-1).files, { "stops.txt": "stop_id\nS1\n" }, name)
    assert.deepEqual(await readdir(env.tmp), [], `${name}: the link's directory is removed`)
    await rm(zipPath)
  }
  // unzip's messages name the zip, never the link.
  const broken = path.join(env.root, "broken[1].zip")
  await writeFile(broken, "not a zip")
  const failed = await env.cli("validate", broken)
  assert.equal(failed.code, 2)
  assert.ok(failed.stderr.includes(broken), failed.stderr)
  assert.ok(!failed.stderr.includes("gtfs-tools-zip-"), failed.stderr)
  assert.deepEqual(await readdir(env.tmp), [])
})

test("an extraction stops past its byte limit, and resolves only once the file is written", async (t) => {
  const root = path.resolve(await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-zip-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const module = path.join(root, "zip.mjs")
  await build({ entryPoints: [new URL("../src/feed/zip.ts", import.meta.url).pathname], outfile: module, bundle: true, platform: "node", format: "esm", target: "node18" })
  const { extractZipEntry } = await import(module)
  const zipPath = await writeRawZip(root, "big.zip", [["stops.txt", "x".repeat(200000)]])
  const target = path.join(root, "stops.txt")
  assert.equal(await extractZipEntry(zipPath, "stops.txt", target), 200000)
  assert.equal((await readFile(target, "utf8")).length, 200000, "written in full when the promise resolves")
  await assert.rejects(
    extractZipEntry(zipPath, "stops.txt", path.join(root, "capped.txt"), 1000),
    (error) => error.name === "EntryTooLargeError" && error.entry === "stops.txt" && error.maxBytes === 1000,
  )
})

test("an entry whose name has *, ?, [, \\ or a leading - is extracted alone: unzip never reads it as a pattern or option", async (t) => {
  const root = path.resolve(await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-unzip-names-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const module = path.join(root, "zip.mjs")
  await build({ entryPoints: [new URL("../src/feed/zip.ts", import.meta.url).pathname], outfile: module, bundle: true, platform: "node", format: "esm", target: "node18" })
  const { extractZipEntry, listZipEntries } = await import(module)
  // import reads stops.txt from a folder of the zip too: [a]/stops.txt would be read as a/stops.txt, and
  // */routes.txt as every routes.txt in a folder, one after the other.
  const entries = [
    ["a/stops.txt", "a\n"],
    ["[a]/stops.txt", "bracket\n"],
    ["b/routes.txt", "b\n"],
    ["*/routes.txt", "star\n"],
    ["c/trips.txt", "c\n"],
    ["?/trips.txt", "question\n"],
    ["d\\calendar.txt", "backslash\n"],
    // unzip reads an argument starting with -d as its extraction folder option.
    ["-dx/stops.txt", "dash\n"],
  ]
  const zipPath = await writeRawZip(root, "folders.zip", entries)
  assert.deepEqual(await listZipEntries(zipPath), entries.map(([name]) => name))
  for (const [entry, content] of entries) {
    const target = path.join(root, "out.txt")
    assert.equal(await extractZipEntry(zipPath, entry, target), content.length, entry)
    assert.equal(await readFile(target, "utf8"), content, entry)
  }
})

test("a zip with two entries of the same name exits 2 without running DuckDB", async (t) => {
  const env = await setup(t)
  const zipPath = await writeRawZip(env.root, "dup.zip", [
    ["stops.txt", "stop_id\nS1\n"],
    ["routes.txt", "route_id\nR1\n"],
    ["stops.txt", "stop_id\nS2\n"],
  ])
  await env.respond()
  const result = await env.cli("validate", zipPath)
  assert.equal(result.code, 2)
  assert.equal(result.stderr, "Validation failed: dup.zip\nThe zip has 2 entries named stops.txt: remove the extra ones and validate again.\n")
  assert.deepEqual(await env.invocations(), [])
  assert.deepEqual(await readdir(env.tmp), [])
})

test("a directory whose file names have another case is validated through lowercase links", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await mkdir(feed)
  await writeFile(path.join(feed, "Stops.txt"), "stop_id\nS1\n")
  await writeFile(path.join(feed, "routes.txt"), "route_id\nR1\n")
  await env.respond()
  const result = await env.cli("validate", feed)
  assert.equal(result.code, 0, result.stderr)
  const [{ directory, files }] = await env.queries()
  assert.equal(path.dirname(directory), env.tmp)
  assert.deepEqual(files, { "routes.txt": "route_id\nR1\n", "stops.txt": "stop_id\nS1\n" })
  assert.deepEqual(await readdir(env.tmp), [], "the links are removed")
  assert.deepEqual((await readdir(feed)).sort(), ["Stops.txt", "routes.txt"], "the feed is untouched")
})

test("a directory path with a control character exits 2 without running DuckDB", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "x\nCOPY (SELECT 42 AS pwned) TO 'pwned.csv';\n--")
  await writeFeedDirectory(feed)
  await env.respond()
  const result = await env.cli("validate", feed)
  assert.equal(result.code, 2)
  assert.equal(
    result.stderr,
    "Validation failed: x\ufffdCOPY (SELECT 42 AS pwned) TO 'pwned.csv';\ufffd--\nThe directory path has a control character, such as a line break: rename it and validate again.\n",
  )
  assert.deepEqual(await env.invocations(), [])
})

test("50,000 notices are read in seconds: DuckDB's output is parsed once", async (t) => {
  const env = await setup(t)
  const count = 50000
  const rows = Array.from({ length: count }, (_, index) =>
    JSON.stringify(notice("foreign_key_violation", "ERROR", "stop_times.txt", index + 2, { fieldName: "stop_id", fieldValue: `S${index}` })),
  )
  // DuckDB 2.0's -json layout: one row per line, the array's brackets on the first and last rows.
  const summary = JSON.stringify([{ severity: "ERROR", code: "foreign_key_violation", total_notices: count }])
  await env.respond({ stdout: `${summary}\n[${rows.join(",\n")}]\n` })
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  const started = Date.now()
  const result = await env.cli("validate", feed, "--format", "csv")
  const elapsed = Date.now() - started
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.stdout.split("\r\n").length - 2, count, "a header and one row per notice")
  assert.ok(elapsed < 20000, `took ${elapsed} ms`)
})

test("notices that tie on code, file and row are ordered by their JSON text", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond({
    summary: [{ severity: "WARNING", code: "stop_too_close_to_non_parent_station", total_notices: 3 }],
    notices: [
      notice("stop_too_close_to_non_parent_station", "WARNING", null, null, { csvRowNumber1: 1320, stopId1: "b" }),
      notice("stop_too_close_to_non_parent_station", "WARNING", null, null, { csvRowNumber1: 507, stopId1: "c" }),
      notice("stop_too_close_to_non_parent_station", "WARNING", null, null, { csvRowNumber1: 1321, stopId1: "a" }),
    ],
  })
  const result = await env.cli("validate", feed, "--format", "json")
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.notices[0].sampleNotices.map((n) => n.csvRowNumber1), [1320, 1321, 507])
})

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal} during validation kills DuckDB, removes the temporary directory and ends the CLI by the signal`, async (t) => {
    const env = await setup(t)
    const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
    await env.respond()
    const { child, exited } = env.start("validate", zipPath)
    let invocation
    for (let attempt = 0; attempt < 200 && !invocation; attempt++) {
      ;[invocation] = await env.runs()
      if (!invocation) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(invocation, "DuckDB never started running the statements")
    // The extraction directory and the work directory DuckDB spills into.
    const work = path.dirname(invocation.tempDirectory)
    assert.equal(path.dirname(work), env.tmp)
    assert.equal(invocation.workMode, 0o700)
    assert.equal((await readdir(env.tmp)).length, 2, "both temporary directories exist while DuckDB runs")
    child.kill(signal)
    assert.deepEqual(await exited, { code: null, signal })
    assert.deepEqual(await readdir(env.tmp), [], "the extraction and work directories are removed")
    // Killed, then reaped once the CLI is gone (allow a moment for the reaping).
    const alive = () => { try { process.kill(invocation.pid, 0); return true } catch { return false } }
    for (let attempt = 0; attempt < 40 && alive(); attempt++) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(alive(), false, "DuckDB was killed")
  })
}

test("a zip without stops.txt is still validated: the validator reports missing files", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "nostops.zip", { "routes.txt": "route_id\nR1\n" })
  await env.respond({ summary: [{ severity: "ERROR", code: "missing_required_file", total_notices: 1 }], notices: [notice("missing_required_file", "ERROR", "stops.txt", null)] })
  const result = await env.cli("validate", zipPath, "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stdout, /missing_required_file/)
  const [{ files }] = await env.queries()
  assert.deepEqual(Object.keys(files), ["routes.txt"])
  assert.deepEqual(await readdir(env.tmp), [])
})

test("when DuckDB fails, validation exits 2 and still removes the temporary directory", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  await env.respond({ stdout: "", stderr: "IO Error: disk on fire\n", exit: 1 })
  const result = await env.cli("validate", zipPath)
  assert.equal(result.code, 2, result.stderr)
  assert.ok(result.stderr.startsWith("Validation failed: feed.zip\n"), result.stderr)
  assert.match(result.stderr, /disk on fire/)
  assert.doesNotMatch(result.stderr, /GTFS_VIZ_DUCKDB_MEMORY_LIMIT/, "no memory hint for other errors")
  assert.equal(result.stdout, "")
  assert.deepEqual((await env.invocations()).map(({ kind }) => kind), ["statements", "run"])
  assert.deepEqual(await readdir(env.tmp), [], "the extraction and work directories are removed")
})

test("an error while the statements run names no install problem: the first DuckDB process already loaded gtfs", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  for (const message of [
    "Invalid Input Error: gtfs_vc_example could not read a value",
    "Out of Memory Error: failed to allocate data of size 1.0 GiB in gtfs_vr_stoptimes_travel_speed",
  ]) {
    await env.respond({ stdout: "", stderr: `${message}\n`, exit: 1 })
    const result = await env.cli("validate", zipPath)
    assert.equal(result.code, 2, result.stderr)
    assert.ok(result.stderr.includes(message), result.stderr)
    assert.doesNotMatch(result.stderr, /gtfs execution failed|installs from|community repository|No fallback/, result.stderr)
    assert.deepEqual((await env.invocations()).slice(-2).map(({ kind }) => kind), ["statements", "run"], "the run failed, not the statement list")
  }
  // The statement list's own process still names install problems.
  await env.respond({ statementsStderr: "IO Error: Failed to download extension \"gtfs\"\n", statementsExit: 1 })
  const install = await env.cli("validate", zipPath)
  assert.equal(install.code, 2, install.stderr)
  assert.match(install.stderr, /installs from the DuckDB community repository/)
})

test("an unreadable local source exits 2 with import's messages, without running DuckDB", async (t) => {
  const env = await setup(t)
  await writeFile(path.join(env.root, "notes.txt"), "not a zip")
  const missing = await env.cli("validate", "missing/feed.zip")
  assert.equal(missing.code, 2)
  assert.equal(missing.stderr, "Validation failed: feed.zip\nGTFS file not found: missing/feed.zip\n")
  const notZip = await env.cli("validate", "notes.txt")
  assert.equal(notZip.code, 2)
  assert.equal(notZip.stderr, "Validation failed: notes.txt\nRequires a .zip file\n")
  await writeFile(path.join(env.root, "broken.zip"), "PK\u0003\u0004 truncated")
  const broken = await env.cli("validate", "broken.zip")
  assert.equal(broken.code, 2)
  assert.ok(broken.stderr.startsWith("Validation failed: broken.zip\n"), broken.stderr)
  assert.deepEqual(await env.invocations(), [])
  assert.deepEqual(await readdir(env.tmp), [])
})

test("a remote http source downloads as import does, is validated, and its download is removed", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "remote.zip", { "stops.txt": "stop_id\nS1\n", "routes.txt": "route_id\nR1\n", "agency.txt": "a\n" })
  const zipBytes = await readFile(zipPath)
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    if (req.url.startsWith("/feeds/remote.zip")) res.writeHead(200, { "content-type": "application/zip" }).end(zipBytes)
    else res.writeHead(404).end("missing")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  // An existing dataset and daemon record are left exactly as they are.
  const statePath = path.join(env.dataRoot, "current", "state.json")
  await mkdir(path.dirname(statePath), { recursive: true })
  await writeFile(statePath, '{"previous":"dataset"}')
  await writeFile(path.join(env.dataRoot, "daemon.json"), '{"pid":0}')
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const result = await env.cli("validate", `${base}/feeds/remote.zip?sig=querysecret0123`, "--format", "json", "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  assert.deepEqual(requests, ["/feeds/remote.zip?sig=querysecret0123"])
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.gtfsInput, `${base}/feeds/remote.zip`)
  assert.ok(!(result.stdout + result.stderr).includes("querysecret"), "the query string leaked")
  const [{ files }] = await env.queries()
  assert.deepEqual(Object.keys(files), ["routes.txt", "stops.txt"])
  for (const { argv, script } of await env.invocations()) {
    assert.ok(!(argv.join(" ") + (script ?? "")).includes("querysecret"), "the query string reached DuckDB")
  }
  assert.deepEqual(await readdir(path.join(env.dataRoot, "downloads")), [], "the download is removed")
  assert.deepEqual(await readdir(env.tmp), [])
  assert.equal(await readFile(statePath, "utf8"), '{"previous":"dataset"}')
  assert.equal(await readFile(path.join(env.dataRoot, "daemon.json"), "utf8"), '{"pid":0}')
  assert.deepEqual((await readdir(path.join(env.dataRoot, "current"))).sort(), ["state.json"])

  const table = await env.cli("validate", `${base}/feeds/remote.zip?sig=querysecret0123`, "--date", "2026-03-01")
  assert.ok(table.stdout.startsWith(`Validated ${base}/feeds/remote.zip for 2026-03-01 `), table.stdout)

  const missing = await env.cli("validate", `${base}/missing.zip?sig=querysecret0123`)
  assert.equal(missing.code, 2, missing.stderr)
  assert.ok(missing.stderr.startsWith(`Validation failed: ${base}/missing.zip\n`), missing.stderr)
  assert.match(missing.stderr, /HTTP 404/)
  assert.ok(!(missing.stdout + missing.stderr).includes("querysecret"), missing.stderr)
  assert.deepEqual(await readdir(path.join(env.dataRoot, "downloads")), [])
  assert.equal((await env.invocations()).length, 4, "no DuckDB run for a failed download")
})

test("refused remote sources exit 2 with import's refusals and print nothing of the input", async (t) => {
  const env = await setup(t)
  for (const [input, label, expected] of [
    ["http://user:***@127.0.0.1:9/feeds/f.zip?sig=querysecret", "http://…", /embedded credentials/],
    ["gs://bucket/feed.zip", "gs://…", /Unsupported import source scheme/],
    ["s3://bucket/feed.zip?s3_secret_access_key=querysecret", "s3://…", /query string/],
    ["s3://bucket/\u001b[31mINJECTED\nline.zip", "s3://…", /control characters/],
  ]) {
    const result = await env.cli("validate", input)
    assert.equal(result.code, 2, input)
    assert.ok(result.stderr.startsWith(`Validation failed: ${label}\n`), result.stderr)
    assert.match(result.stderr, expected)
    for (const leaked of ["urlpassword", "querysecret", "user:", "\u001b"]) assert.ok(!(result.stdout + result.stderr).includes(leaked), `${leaked}: ${result.stderr}`)
  }
  assert.deepEqual(await env.invocations(), [])
})

test("text from the feed or DuckDB is printed without terminal escape sequences", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed\u001b]0;title\u0007.zip", { "stops.txt": "stop_id\nS1\n" })
  await env.respond({ summary: [{ severity: "WARNING", code: "evil\u001b[2Jcode\u202e", total_notices: 1 }], notices: [] })
  const result = await env.cli("validate", zipPath, "--date", "2026-03-01")
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /[\u001b\u0007\u202e]/)
  assert.match(result.stdout, /evilcode/)
  await env.respond({ stdout: "", stderr: "IO Error: bad \u001b[31mred\u001b[0m\n", exit: 1 })
  const failed = await env.cli("validate", zipPath)
  assert.equal(failed.code, 2)
  assert.doesNotMatch(failed.stderr, /[\u001b\u0007]/)
  // A directory, whose path reaches the SQL, is refused, and its name is shown without the escape.
  const feed = path.join(env.root, "feed\u001b]0;title\u0007")
  await writeFeedDirectory(feed)
  const refused = await env.cli("validate", feed)
  assert.equal(refused.code, 2)
  assert.doesNotMatch(refused.stderr, /[\u001b\u0007]/)
})

test("the statements reach DuckDB in step order from a script file, each its own statement, none on argv", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  // Paris's statements are hundreds of KB: far more than argv may hold on Windows (32 KB).
  const big = `INSERT INTO gtfs_vc_rule_notices SELECT 'x', '${"y".repeat(400_000)}';`
  const statements = [
    { step: 3, section: "finish", file: null, sql: "SELECT * FROM gtfs_validation_summary();" },
    { step: 1, section: "schema", file: null, sql: "CREATE OR REPLACE TEMP TABLE gtfs_validation_state (validation_date DATE);" },
    { step: 2, section: "load", file: "stops.txt", sql: big },
  ]
  await env.respond({ summary: SUMMARY, notices: NOTICES, statements })
  const result = await env.cli("validate", feed, "--date", "2026-03-01", "--format", "json")
  assert.equal(result.code, 1, result.stderr)
  assert.equal(JSON.parse(result.stdout).notices.length, SUMMARY.length, "the summary and notices are parsed as before")
  const [run] = await env.runs()
  for (const { sql } of statements) assert.ok(!run.argv.some((value) => value.includes(sql)), "a statement is on argv")
  assert.ok(run.argv.join(" ").length < 4096, "argv stays small")
  assert.equal(run.argv[run.argv.indexOf("-f") + 1], run.scriptPath)
  assert.equal(path.dirname(run.scriptPath), path.dirname(run.tempDirectory), "the script is in the private work directory")
  const { script } = run
  const positions = [statements[1], statements[2], statements[0]].map(({ sql }) => script.indexOf(sql))
  assert.ok(positions.every((position) => position >= 0), "every statement is in the script")
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, "in step order")
  // Each statement is ended on a line of its own, so a trailing comment never joins it to the next one.
  for (const { sql } of statements) assert.ok(script.includes(`${sql}\n;\n`), sql.slice(0, 60))
  // Only the last statement's rows (the summary) are printed, then the notices.
  const trash = script.indexOf(".mode trash\n")
  const json = script.indexOf(".mode json\n")
  assert.ok(trash >= 0 && trash < positions[0], "earlier statements print nothing")
  assert.ok(json > positions[1] && json < positions[2], "the last statement prints its rows as JSON")
  assert.ok(script.indexOf("FROM gtfs_validation_notices") > positions[2])
})

test("a statement whose path literal holds a quote, a ; and a newline reaches DuckDB intact", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  const tricky = "CREATE OR REPLACE TEMP TABLE gtfs_vc_lines AS SELECT * FROM read_text('/feeds/it''s; DROP TABLE x;\n-- feed/stops.txt'); -- loaded; done"
  await env.respond({ statements: [{ step: 1, section: "load", file: "stops.txt", sql: tricky }, ...STATEMENTS.slice(-1).map((row) => ({ ...row, step: 2 }))] })
  const result = await env.cli("validate", feed)
  assert.equal(result.code, 0, result.stderr)
  const [run] = await env.runs()
  assert.ok(run.script.includes(`\n${tricky}\n;\n`), run.script)
})

test("DuckDB spills into a private work directory that is removed afterwards, never into the current directory", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond({ summary: SUMMARY, notices: NOTICES })
  const result = await env.cli("validate", feed)
  assert.equal(result.code, 1, result.stderr)
  const [query, run] = await env.invocations()
  const work = path.dirname(run.tempDirectory)
  assert.equal(path.dirname(work), env.tmp, "a new directory in the system temporary directory")
  assert.equal(run.workMode, 0o700, "private")
  assert.equal(query.tempDirectory, run.tempDirectory, "the statement query cannot spill into the current directory either")
  assert.ok(!run.tempDirectory.startsWith(env.root + path.sep + ".tmp"), run.tempDirectory)
  assert.deepEqual(await readdir(env.tmp), [], "the work directory is removed after success")
  // A new one per validation.
  await env.cli("validate", feed)
  assert.notEqual((await env.runs())[1].tempDirectory, run.tempDirectory)
  assert.deepEqual(await readdir(env.tmp), [])
  // After a DuckDB failure, in either process.
  await env.respond({ stdout: "", stderr: "Binder Error: no\n", exit: 1 })
  assert.equal((await env.cli("validate", feed)).code, 2)
  await env.respond({ statementsStderr: "IO Error: no\n", statementsExit: 1 })
  assert.equal((await env.cli("validate", feed)).code, 2)
  assert.deepEqual(await readdir(env.tmp), [], "the work directory is removed after a failure")
})

test("GTFS_VIZ_DUCKDB_TEMP_DIRECTORY wins over the private work directory", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeedDirectory(feed)
  await env.respond()
  const spill = path.join(env.root, "my spill's dir")
  const result = await env.cli("validate", feed, { GTFS_VIZ_DUCKDB_TEMP_DIRECTORY: spill })
  assert.equal(result.code, 0, result.stderr)
  const invocations = await env.invocations()
  assert.equal(invocations.length, 2)
  for (const { tempDirectory } of invocations) assert.equal(tempDirectory, spill)
  // The script still lives in a private work directory, removed afterwards.
  assert.equal(path.dirname(path.dirname(invocations[1].scriptPath)), env.tmp)
  assert.deepEqual(await readdir(env.tmp), [])
})

test("memory and temp-space errors name the memory limit and threads and how to change them", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  for (const message of [
    "Out of Memory Error: could not allocate block of size 256.0 KiB (2.9 GiB/3.0 GiB used)",
    'IO Error: failed to offload data block of size 256.0 KiB (2.9 GiB/3.0 GiB used). This limit was set by the \'max_temp_directory_size\' setting.',
    "Out of Memory Error: failed to allocate data of size 1.0 GiB",
    // The spill disk filled up before max_temp_directory_size was reached.
    'IO Error: Could not write file "/tmp/w/duckdb-temp/duckdb_temp_storage_S256K-0.tmp": No space left on device',
  ]) {
    await env.respond({ stdout: "", stderr: `${message}\n`, exit: 1 })
    const result = await env.cli("validate", zipPath, { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: "3GB", GTFS_VIZ_DUCKDB_THREADS: "2" })
    assert.equal(result.code, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.ok(result.stderr.startsWith("Validation failed: feed.zip\n"), result.stderr)
    assert.ok(result.stderr.includes(message.split(" (")[0]), result.stderr)
    const hint = result.stderr.trimEnd().split("\n").at(-1)
    assert.match(hint, /memory_limit 3GB/, hint)
    assert.match(hint, /\b2 threads\b/, hint)
    for (const name of ["GTFS_VIZ_DUCKDB_MEMORY_LIMIT", "GTFS_VIZ_DUCKDB_THREADS", "GTFS_VIZ_DUCKDB_TEMP_DIRECTORY"]) assert.ok(hint.includes(name), `${name}: ${hint}`)
    assert.match(hint, /GiB of free disk/, hint)
    assert.deepEqual(await readdir(env.tmp), [])
  }
  // With one thread already, the hint does not suggest fewer threads.
  await env.respond({ stdout: "", stderr: "Out of Memory Error: could not allocate block of size 256.0 KiB\n", exit: 1 })
  const single = await env.cli("validate", zipPath, { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: "3GB", GTFS_VIZ_DUCKDB_THREADS: "1" })
  assert.equal(single.code, 2, single.stderr)
  const singleHint = single.stderr.trimEnd().split("\n").at(-1)
  assert.match(singleHint, /memory_limit 3GB and 1 thread\b/, singleHint)
  assert.doesNotMatch(singleHint, /GTFS_VIZ_DUCKDB_THREADS/, singleHint)
  for (const name of ["GTFS_VIZ_DUCKDB_MEMORY_LIMIT", "GTFS_VIZ_DUCKDB_TEMP_DIRECTORY"]) assert.ok(singleHint.includes(name), `${name}: ${singleHint}`)
  // The hint is added after redaction-safe text: escape sequences in DuckDB's message never reach the terminal.
  await env.respond({ stdout: "", stderr: "Out of Memory Error: \u001b[31mcould not allocate\u001b[0m\n", exit: 1 })
  const escaped = await env.cli("validate", zipPath)
  assert.equal(escaped.code, 2)
  assert.doesNotMatch(escaped.stderr, /\u001b/)
  // No limit is set here, so the hint names DuckDB's default and the other settings (not the limit).
  assert.match(escaped.stderr, /default memory limit \(80% of RAM\)[^\n]*GTFS_VIZ_DUCKDB_TEMP_DIRECTORY/)
})

test("a DuckDB the system stops with a signal names the signal and how to use less memory", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  // A process the system or a memory guard kills prints nothing and leaves no exit code.
  await env.respond({ stdout: "", signal: "SIGKILL" })
  const result = await env.cli("validate", zipPath, { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: "3GB", GTFS_VIZ_DUCKDB_THREADS: "2" })
  assert.equal(result.code, 2, result.stderr)
  assert.equal(result.stdout, "")
  assert.ok(result.stderr.startsWith("Validation failed: feed.zip\n"), result.stderr)
  assert.doesNotMatch(result.stderr, /exited with null/, result.stderr)
  const hint = result.stderr.trimEnd().split("\n").at(-1)
  assert.match(hint, /^DuckDB was stopped by SIGKILL\b/, hint)
  assert.match(hint, /memory_limit 3GB and 2 threads/, hint)
  // More memory would not help: a lower limit makes DuckDB spill sooner, and fewer threads use less.
  assert.match(hint, /GTFS_VIZ_DUCKDB_MEMORY_LIMIT lower/, hint)
  assert.match(hint, /GTFS_VIZ_DUCKDB_THREADS to 1/, hint)
  assert.deepEqual(await readdir(env.tmp), [])
})

test("without GTFS_VIZ_DUCKDB_MEMORY_LIMIT the hints name DuckDB's default memory limit; an invalid value counts as unset", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  for (const limit of [undefined, "lots"]) {
    const extra = limit === undefined ? {} : { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: limit }
    await env.respond({ stdout: "", stderr: "Out of Memory Error: could not allocate block of size 256.0 KiB\n", exit: 1 })
    const memory = await env.cli("validate", zipPath, { ...extra, GTFS_VIZ_DUCKDB_THREADS: "2" })
    assert.equal(memory.code, 2, memory.stderr)
    const memoryHint = memory.stderr.trimEnd().split("\n").at(-1)
    assert.match(memoryHint, /with DuckDB's default memory limit \(80% of RAM\) and 2 threads/, memoryHint)
    assert.doesNotMatch(memoryHint, /memory_limit \d|4 ?GB|cap/i, memoryHint)
    // DuckDB already has most of the RAM, so an example such as 8GB would lower the limit: no advice to raise it.
    assert.doesNotMatch(memoryHint, /8GB|more memory|raise/i, memoryHint)
    assert.match(memoryHint, /^DuckDB ran out of memory or temporary disk space with DuckDB's default memory limit \(80% of RAM\) and 2 threads: it already has most of the RAM, so set GTFS_VIZ_DUCKDB_THREADS \(such as 1\) to use less, or set GTFS_VIZ_DUCKDB_TEMP_DIRECTORY to spill to a disk with more free space/, memoryHint)

    await env.respond({ stdout: "", signal: "SIGKILL" })
    const killed = await env.cli("validate", zipPath, { ...extra, GTFS_VIZ_DUCKDB_THREADS: "2" })
    assert.equal(killed.code, 2, killed.stderr)
    const killedHint = killed.stderr.trimEnd().split("\n").at(-1)
    assert.match(killedHint, /^DuckDB was stopped by SIGKILL while it ran with DuckDB's default memory limit \(80% of RAM\) and 2 threads\./, killedHint)
    assert.match(killedHint, /set GTFS_VIZ_DUCKDB_MEMORY_LIMIT below DuckDB's default \(such as 4GB on a 16 GB machine\) so that DuckDB spills to disk sooner and GTFS_VIZ_DUCKDB_THREADS to 1\.$/, killedHint)
    assert.doesNotMatch(killedHint, /2GB/, killedHint)
  }
  // With one thread already, neither hint suggests fewer threads.
  await env.respond({ stdout: "", stderr: "Out of Memory Error: could not allocate block of size 256.0 KiB\n", exit: 1 })
  const single = await env.cli("validate", zipPath, { GTFS_VIZ_DUCKDB_THREADS: "1" })
  const singleHint = single.stderr.trimEnd().split("\n").at(-1)
  assert.match(singleHint, /default memory limit \(80% of RAM\) and 1 thread: it already has most of the RAM, so set GTFS_VIZ_DUCKDB_TEMP_DIRECTORY to spill/, singleHint)
  assert.doesNotMatch(singleHint, /GTFS_VIZ_DUCKDB_THREADS|8GB/, singleHint)
})

test("with GTFS_VIZ_DUCKDB_MEMORY_LIMIT set, the out-of-memory hint names it and says to raise it", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  await env.respond({ stdout: "", stderr: "Out of Memory Error: could not allocate block of size 256.0 KiB\n", exit: 1 })
  const result = await env.cli("validate", zipPath, { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: "3GB", GTFS_VIZ_DUCKDB_THREADS: "2" })
  assert.equal(result.code, 2, result.stderr)
  const hint = result.stderr.trimEnd().split("\n").at(-1)
  assert.match(hint, /^DuckDB ran out of memory or temporary disk space with memory_limit 3GB and 2 threads: raise GTFS_VIZ_DUCKDB_MEMORY_LIMIT above 3GB to give it more memory, set GTFS_VIZ_DUCKDB_THREADS \(such as 1\) to use less, or set GTFS_VIZ_DUCKDB_TEMP_DIRECTORY to spill/, hint)
  assert.doesNotMatch(hint, /8GB|default memory limit/, hint)
})

test("a DuckDB that crashes with another signal keeps its own message and gets no memory advice", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  await env.respond({ stdout: "", stderr: "INTERNAL Error: assertion failed in statement 7\n", signal: "SIGABRT" })
  const result = await env.cli("validate", zipPath)
  assert.equal(result.code, 2, result.stderr)
  assert.ok(result.stderr.startsWith("Validation failed: feed.zip\n"), result.stderr)
  // DuckDB's own message stays, and the hint names the signal after it.
  assert.match(result.stderr.trimEnd(), /\nINTERNAL Error: assertion failed in statement 7\nDuckDB crashed with SIGABRT\.$/, result.stderr)
  assert.doesNotMatch(result.stderr, /memory|GTFS_VIZ_DUCKDB/i, result.stderr)
  assert.deepEqual(await readdir(env.tmp), [])
})

test("the DuckDB that lists the statements, stopped by SIGKILL, gets the signal hint, not install guidance", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  // The wrapper's path holds "gtfs", and it prints nothing, so only the path could look like a gtfs error.
  const wrapper = path.join(env.root, "gtfs-wrapper")
  await mkdir(wrapper)
  const fake = path.join(wrapper, "duckdb.mjs")
  await copyFile(path.join(env.root, "fake-duckdb.mjs"), fake)
  await env.respond({ statementsSignal: "SIGKILL", statementsExit: 0 })
  const result = await env.cli("validate", zipPath, { DUCKDB_BIN: fake, GTFS_VIZ_DUCKDB_MEMORY_LIMIT: "3GB", GTFS_VIZ_DUCKDB_THREADS: "2" })
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /DuckDB was stopped by SIGKILL while it ran with memory_limit 3GB and 2 threads/, result.stderr)
  assert.doesNotMatch(result.stderr, /gtfs execution failed|installs from/, result.stderr)
})

test("a failing DuckDB whose path holds gtfs, with no gtfs error on stderr, gets no repository guidance", async (t) => {
  const env = await setup(t)
  const zipPath = await makeZip(env.root, "feed.zip", { "stops.txt": "stop_id\nS1\n" })
  const wrapper = path.join(env.root, "gtfs-wrapper")
  await mkdir(wrapper)
  const fake = path.join(wrapper, "duckdb.mjs")
  await copyFile(path.join(env.root, "fake-duckdb.mjs"), fake)
  await env.respond({ statementsExit: 1, statementsStderr: "Error: something else failed\n" })
  const result = await env.cli("validate", zipPath, { DUCKDB_BIN: fake })
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /something else failed/, result.stderr)
  assert.doesNotMatch(result.stderr, /gtfs execution failed|installs from|repository/i, result.stderr)
})

test("usage errors exit 2 without running DuckDB", async (t) => {
  const env = await setup(t)
  await writeFile(path.join(env.root, "feed.zip"), "PK")
  const cases = [
    [[], /Usage: gtfs-tools validate </],
    [["feed.zip", "other.zip"], /Usage: gtfs-tools validate </],
    [["feed.zip", "--format", "xml"], /--format/],
    [["feed.zip", "--format"], /--format/],
    [["feed.zip", "--data"], /--data/],
    [["feed.zip", "--url"], /--url/],
    [["feed.zip", "--dashboard"], /--dashboard/],
  ]
  for (const [args, expected] of cases) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    assert.match(result.stderr, expected, args.join(" "))
    assert.equal(result.stdout, "", args.join(" "))
  }
  assert.deepEqual(await env.invocations(), [])
})

test("help documents validate, its sources, formats and exit codes", async (t) => {
  const env = await setup(t)
  for (const args of [["help", "validate"], ["validate", "-h"], ["h", "validate"]]) {
    const help = await env.cli(...args)
    assert.equal(help.code, 0, help.stderr)
    for (const text of [USAGE, "--date YYYY-MM-DD", "--format", "json", "csv", "report.json", "Exit codes", "UPDATE EXTENSIONS (gtfs)"]) {
      assert.ok(help.stdout.includes(text), `${text} missing from:\n${help.stdout}`)
    }
    assert.match(help.stdout, /0\s+No ERROR notice/)
    assert.match(help.stdout, /1\s+At least one ERROR notice/)
    assert.match(help.stdout, /2\s+Validation could not run/)
    assert.doesNotMatch(help.stdout, /gtfs_validate pragma/, "validate no longer runs the pragma")
    assert.match(help.stdout, /gtfs_validate_sql/)
    assert.match(help.stdout, /one at a time/)
    assert.match(help.stdout, /GTFS_VIZ_DUCKDB_MEMORY_LIMIT/)
    // The default is conditional, and a shared machine should lower it.
    const flat = help.stdout.replace(/\s+/g, " ")
    assert.match(flat, /its own default memory limit \(80% of RAM\) unless GTFS_VIZ_DUCKDB_MEMORY_LIMIT sets one/, flat)
    assert.match(flat, /machine shared with other heavy processes, set a lower GTFS_VIZ_DUCKDB_MEMORY_LIMIT/, flat)
    // At the default, a very large feed needs spill space or fewer threads, not more memory.
    assert.match(flat, /Very large feeds can need more free disk for the spill or fewer threads; with a limit you set, a higher limit\./, flat)
    assert.doesNotMatch(flat, /need more memory/, flat)
  }
  const general = await env.cli("help")
  assert.ok(general.stdout.includes("validate <feed.zip|directory|https://…|s3://…|r2://…>"), general.stdout)
  // The memory default is DuckDB's own (80% of RAM), overridable; no "cap" wording.
  assert.match(general.stdout, /GTFS_VIZ_DUCKDB_MEMORY_LIMIT +Override DuckDB's default memory limit \(80% of RAM\)/, general.stdout)
  assert.doesNotMatch(general.stdout, /host-aware|memory cap/, general.stdout)
  const examples = await env.cli("examples")
  assert.match(examples.stdout, /gtfs-tools validate \.\/feed\.zip/)
})

// What `SELECT code, severity, fields, field_types, summary FROM gtfs_validation_rules() WHERE reachable`
// prints: comma-joined field lists, in code order.
const RULES = [
  { code: "big_gap_in_service", severity: "INFO", fields: "gapDurationDays,gapEndDate,gapStartDate,serviceId", field_types: "integer,string,string,string", summary: "A service has a gap of at least 30 days." },
  { code: "duplicate_key", severity: "ERROR", fields: "fieldName1,fieldName2,fieldValue1,fieldValue2,filename,newCsvRowNumber,oldCsvRowNumber", field_types: "string,string,object,object,string,integer,integer", summary: "Duplicated entity." },
  { code: "missing_recommended_file", severity: "WARNING", fields: "filename", field_types: "string", summary: "A recommended file is missing." },
]

test("validate --rules lists the notice codes from gtfs_validation_rules, with the subfolder code, without a feed", async (t) => {
  const env = await setup(t)
  await env.respond({ stdout: duckDbJson(RULES) })
  const table = await env.cli("validate", "--rules")
  assert.equal(table.code, 0, table.stderr)
  assert.equal(table.stderr, "")
  const lines = table.stdout.split("\n")
  assert.equal(lines[0], "4 notice codes gtfs-tools validate can report (fields: --rules --format json or csv)")
  assert.deepEqual(
    lines.slice(4).filter(Boolean).map((line) => line.split(/ {2,}/).slice(0, 2)),
    [["ERROR", "duplicate_key"], ["ERROR", "invalid_input_files_in_subfolder"], ["WARNING", "missing_recommended_file"], ["INFO", "big_gap_in_service"]],
  )
  assert.match(table.stdout, /invalid_input_files_in_subfolder +At least 1 GTFS file is in a subfolder\.\n/)

  const json = await env.cli("validate", "--rules", "--format", "json")
  assert.equal(json.code, 0, json.stderr)
  const rules = JSON.parse(json.stdout)
  assert.deepEqual(rules.map(({ code }) => code), ["duplicate_key", "invalid_input_files_in_subfolder", "missing_recommended_file", "big_gap_in_service"])
  assert.deepEqual(rules[3], {
    code: "big_gap_in_service",
    severity: "INFO",
    fields: { gapDurationDays: "integer", gapEndDate: "string", gapStartDate: "string", serviceId: "string" },
    summary: "A service has a gap of at least 30 days.",
  })
  assert.deepEqual(rules[1], { code: "invalid_input_files_in_subfolder", severity: "ERROR", fields: {}, summary: "At least 1 GTFS file is in a subfolder." })

  const csv = await env.cli("validate", "--rules", "--format", "csv")
  assert.equal(csv.code, 0, csv.stderr)
  assert.equal(
    csv.stdout,
    "code,severity,fields,summary\r\n" +
      "duplicate_key,ERROR,fieldName1 fieldName2 fieldValue1 fieldValue2 filename newCsvRowNumber oldCsvRowNumber,Duplicated entity.\r\n" +
      "invalid_input_files_in_subfolder,ERROR,,At least 1 GTFS file is in a subfolder.\r\n" +
      "missing_recommended_file,WARNING,filename,A recommended file is missing.\r\n" +
      "big_gap_in_service,INFO,gapDurationDays gapEndDate gapStartDate serviceId,A service has a gap of at least 30 days.\r\n",
  )

  // One in-memory DuckDB run per listing, querying only the reachable codes; no statements, no feed, no
  // work directory.
  const invocations = await env.invocations()
  assert.deepEqual(invocations.map(({ kind }) => kind), ["other", "other", "other"])
  for (const { argv, sql } of invocations) {
    assert.match(sql, /FROM gtfs_validation_rules\(\) WHERE reachable/)
    // DuckDB 1.4 joins an empty list to NULL.
    assert.match(sql, /coalesce\(array_to_string\(notice_fields, ','\), ''\) AS fields, coalesce\(array_to_string\(notice_field_types, ','\), ''\) AS field_types/)
    assert.ok(argv.includes(":memory:"), argv.join(" "))
    assert.doesNotMatch(argv.join("\n"), /UPDATE EXTENSIONS|FORCE INSTALL/)
  }
  assert.deepEqual(await readdir(env.tmp), [])
})

test("validate --rules strips terminal control characters from the table and keeps the extension's subfolder row", async (t) => {
  const env = await setup(t)
  const subfolder = { code: "invalid_input_files_in_subfolder", severity: "ERROR", fields: "", field_types: "", summary: "From the extension." }
  await env.respond({ stdout: duckDbJson([{ ...RULES[2], summary: "Missing \u001b[31mfile\u001b[0m." }, subfolder]) })
  const table = await env.cli("validate", "--rules")
  assert.equal(table.code, 0, table.stderr)
  assert.doesNotMatch(table.stdout, /\u001b/)
  assert.match(table.stdout, /^2 notice codes/)
  assert.match(table.stdout, /invalid_input_files_in_subfolder +From the extension\.\n/)
})

test("validate --rules takes no feed and no other flag, and exits 2 without running DuckDB", async (t) => {
  const env = await setup(t)
  await env.respond({ stdout: duckDbJson(RULES) })
  for (const args of [["--rules", "feed.zip"], ["feed.zip", "--rules"], ["--rules", "--date", "2026-03-01"], ["--rules", "--format", "xml"]]) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, args.includes("xml") ? /Use --format table, --format json or --format csv\./ : /validate --rules lists the notice codes and takes no feed and no flag but --format\. Usage: gtfs-tools validate --rules \[--format table\|json\|csv\]/)
  }
  assert.deepEqual(await env.invocations(), [])
})

test("validate --rules with an extension without gtfs_validation_rules exits 2 with update guidance", async (t) => {
  const env = await setup(t)
  await env.respond({ stderr: 'Catalog Error: Table Function with name gtfs_validation_rules does not exist!\nDid you mean "gtfs_import"?\n', exit: 1 })
  const result = await env.cli("validate", "--rules")
  assert.equal(result.code, 2, result.stderr)
  assert.equal(result.stdout, "")
  assert.ok(result.stderr.startsWith("Could not list the validation rules\n"), result.stderr)
  assert.match(result.stderr, /has no gtfs_validation_rules function: validation needs the gtfs extension 1\.1\.0 or later/)
  assert.ok(result.stderr.includes('duckdb -c "UPDATE EXTENSIONS (gtfs)"'), result.stderr)

  await env.respond({ stdout: duckDbJson([{ code: "duplicate_key", severity: "ERROR", fields: "filename", summary: "Duplicated entity." }]) })
  const unexpected = await env.cli("validate", "--rules", "--format", "json")
  assert.equal(unexpected.code, 2, unexpected.stderr)
  assert.equal(unexpected.stdout, "")
  assert.match(unexpected.stderr, /Unexpected DuckDB output from gtfs_validation_rules: a row without code, severity, fields, field_types and summary/)
})

// ---------------------------------------------------------------- --fixes and --fix

const FIXABLE = ["duplicate_key", "invalid_date", "missing_recommended_field"]
const FIX_FEED = {
  "stops.txt": '\ufeffstop_id,stop_name,stop_lat,stop_lon\r\nS1,"One, North",40.0,-73.0\r\nS2,Two,40.1,-73.1\r\nS2,Two,40.1,-73.1\r\n',
  "calendar.txt": "service_id,monday,start_date,end_date\nWK,1,2026-01-05,20261231\n",
  "trips.txt": "route_id,service_id,trip_id\nR1,WK,T1\nR1,WK,T2",
  // Not one of the files the rules cover: the copy keeps it as it is.
  "agency.txt": "agency_id,agency_name\n1,Caf\u00e9\n",
}
const FIXED_FEED = {
  ...FIX_FEED,
  "stops.txt": FIX_FEED["stops.txt"].replace("S2,Two,40.1,-73.1\r\n", ""),
  "calendar.txt": FIX_FEED["calendar.txt"].replace("2026-01-05", "20260105"),
  "trips.txt": 'route_id,service_id,trip_id,trip_headsign\nR1,WK,T1,"Two, South"\nR1,WK,T2,',
}
const FIX_SUMMARY = [
  { severity: "ERROR", code: "duplicate_key", total_notices: 1 },
  { severity: "ERROR", code: "invalid_date", total_notices: 2 },
  { severity: "WARNING", code: "missing_recommended_field", total_notices: 2 },
  { severity: "INFO", code: "unknown_column", total_notices: 1 },
]
// As the CLI's query for --fix returns them: by file and row, then in the order they apply.
const PLAN = [
  { filename: "calendar.txt", csv_row_number: 2, action: "update", field: "start_date", new_value: "20260105" },
  { filename: "stops.txt", csv_row_number: 4, action: "delete", field: null, new_value: null },
  { filename: "trips.txt", csv_row_number: 2, action: "update", field: "trip_headsign", new_value: "TWO, SOUTH" },
  { filename: "trips.txt", csv_row_number: 2, action: "update", field: "trip_headsign", new_value: "Two, South" },
]
const LEFT = [
  { severity: "ERROR", code: "invalid_date", total_notices: 1 },
  { severity: "WARNING", code: "missing_recommended_field", total_notices: 1 },
  { severity: "INFO", code: "unknown_column", total_notices: 1 },
]
const LEFT_NOTICES = [notice("invalid_date", "ERROR", "calendar.txt", 3, { fieldName: "end_date", fieldValue: "31/12/2026" })]

const writeFeed = async (directory, files = FIX_FEED) => {
  await mkdir(directory, { recursive: true })
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(directory, name), content)
}
const readFeed = async (directory) => Object.fromEntries(await Promise.all((await readdir(directory)).map(async (name) => [name, await readFile(path.join(directory, name), "utf8")])))
const readZip = async (env, zipPath) => {
  const directory = await mkdtemp(path.join(env.root, "unzipped-"))
  const unzipped = await run("unzip", ["-q", zipPath, "-d", directory])
  assert.equal(unzipped.code, 0, unzipped.stderr)
  return readFeed(directory)
}
const workDirectories = async (env) => (await readdir(env.root)).filter((name) => name.startsWith(".gtfs-tools-fix-"))

test("a value too large for a number is text in the JSON report, and stays as the validator writes it in the CSV", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  // DuckDB prints the notice, a JSON column, as text: it holds Infinity as the extension writes it.
  const row = notice("number_out_of_range", "ERROR", "stops.txt", 2, { fieldName: 'Infinity "NaN" \\', fieldValue: 0, others: [0, 1] })
  row.notice = row.notice.replace(":0,", ":Infinity,").replace("[0,1]", "[-Infinity,NaN]")
  assert.ok(row.notice.includes('"fieldValue":Infinity,"others":[-Infinity,NaN]'), row.notice)
  await env.respond({ summary: [{ severity: "ERROR", code: "number_out_of_range", total_notices: 1 }], notices: [row] })
  const json = await env.cli("validate", "feed", "--format", "json")
  assert.equal(json.code, 1, json.stderr)
  const [sample] = JSON.parse(json.stdout).notices[0].sampleNotices
  assert.equal(sample.fieldName, 'Infinity "NaN" \\')
  assert.equal(sample.fieldValue, "Infinity")
  assert.deepEqual(sample.others, ["-Infinity", "NaN"])
  const csv = await env.cli("validate", "feed", "--format", "csv")
  assert.ok(csv.stdout.includes('""fieldValue"":Infinity'), csv.stdout)
})

test("--fixes lists what can be fixed by rule, with the first edit of each, and changes nothing", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const example = (row) => JSON.stringify({ filename: "stops.txt", csv_row_number: 4, action: "update", field: "stop_name", old_value: null, new_value: null, ...row })
  await env.respond({
    fixable: FIXABLE,
    before: {
      summary: FIX_SUMMARY,
      fixes: [
        { code: "invalid_date", severity: "ERROR", edits: 1, notices: 1, example: example({ filename: "calendar.txt", csv_row_number: 2, field: "start_date", old_value: "2026-01-05", new_value: "20260105" }) },
        { code: "missing_recommended_field", severity: "WARNING", edits: 3, notices: 2, example: example({ new_value: `${"long ".repeat(12)}\u001b[31m` }) },
        { code: "duplicate_key", severity: "ERROR", edits: 1, notices: 1, example: example({ action: "delete", field: null }) },
      ],
    },
  })
  // The feed can come before or after the flag.
  for (const args of [["feed", "--fixes"], ["--fixes", "feed"]]) {
    const result = await env.cli("validate", ...args, "--date", "2026-03-01")
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stderr, "")
    const lines = result.stdout.split("\n")
    assert.equal(lines[0], "Fixes for feed, validated for 2026-03-01 with the gtfs DuckDB extension")
    assert.match(lines[2], /^severity +code +notices fixed +edits +first edit$/)
    assert.match(lines[4], /^ERROR +invalid_date +1 of 2 +1 +calendar\.txt line 2, start_date: 2026-01-05 → 20260105$/)
    assert.match(lines[5], /^WARNING +missing_recommended_field +2 of 2 +3 +stops\.txt line 4, stop_name: \(empty\) → long long [a-z ]+…$/)
    assert.match(lines[6], /^ERROR +duplicate_key +1 of 1 +1 +stops\.txt line 4: deleted$/)
    assert.equal(lines[8], "5 edits for 4 of 5 errors and warnings. Nothing was changed.")
    assert.ok(lines.includes("Make them in a copy and validate it: --fix all --output <directory>"), result.stdout)
    assert.ok(!result.stdout.includes("\u001b"), "no escape sequences of the feed")
  }
  const [query] = await env.queries()
  assert.match(query.sql, /SELECT code AS fixable_code FROM gtfs_validation_fixable_codes\(\)/)
  const [ran] = await env.runs()
  assert.match(ran.script, /SELECT \* FROM gtfs_validation_summary\(\);\n;\nSELECT code, severity, count\(\*\) AS edits[^\n]* FROM gtfs_validation_fixes\(\) GROUP BY [^\n]*;\n$/)
  assert.deepEqual(await readFeed(path.join(env.root, "feed")), FIX_FEED)
})

test("--fixes on a feed without any says so, and a validation without --fixes never asks for them", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const summary = [{ severity: "WARNING", code: "stop_without_stop_time", total_notices: 1 }]
  await env.respond({ fixable: FIXABLE, summary, before: { summary, fixes: [] } })
  const none = await env.cli("validate", "feed", "--fixes")
  assert.equal(none.code, 0, none.stderr)
  assert.match(none.stdout, /\n\nNo fixes: the feed's own data does not answer any of its 1 error or warning\.\n$/)
  const json = await env.cli("validate", "feed", "--fixes", "--format", "json")
  assert.deepEqual(JSON.parse(json.stdout), [])

  const plain = await env.cli("validate", "feed")
  assert.equal(plain.code, 0, plain.stderr)
  const asked = [...(await env.queries()), ...(await env.runs())].map(({ sql, script }) => /gtfs_validation_fix/.test(sql + script))
  assert.deepEqual(asked, [true, true, false, true, true, false])
})

test("--fixes with --format json and csv prints every edit with its notice", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const date = { csvRowNumber: 2, fieldName: "start_date", fieldValue: "2026-01-05", filename: "calendar.txt" }
  const key = { filename: "stops.txt", fieldValue1: "S2", newCsvRowNumber: 4, oldCsvRowNumber: 3 }
  const fixes = [
    { code: "invalid_date", severity: "ERROR", filename: "calendar.txt", csv_row_number: 2, action: "update", field: "start_date", old_value: "2026-01-05", new_value: "20260105", description: "Write the date as YYYYMMDD.", notice: JSON.stringify(date) },
    { code: "duplicate_key", severity: "ERROR", filename: "stops.txt", csv_row_number: 4, action: "delete", field: null, old_value: null, new_value: null, description: "Delete the copy.", notice: JSON.stringify(key) },
  ]
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes } })
  const json = await env.cli("validate", "feed", "--fixes", "--format", "json")
  assert.equal(json.code, 1, json.stderr)
  assert.deepEqual(JSON.parse(json.stdout), [
    { code: "invalid_date", severity: "ERROR", filename: "calendar.txt", csvRowNumber: 2, action: "update", field: "start_date", oldValue: "2026-01-05", newValue: "20260105", description: "Write the date as YYYYMMDD.", notice: date },
    { code: "duplicate_key", severity: "ERROR", filename: "stops.txt", csvRowNumber: 4, action: "delete", field: null, oldValue: null, newValue: null, description: "Delete the copy.", notice: key },
  ])
  const csv = await env.cli("validate", "feed", "--fixes", "--format", "csv")
  const quoted = (value) => `"${JSON.stringify(value).replaceAll('"', '""')}"`
  assert.equal(
    csv.stdout,
    [
      "code,severity,filename,csv_row_number,action,field,old_value,new_value,description,notice",
      `invalid_date,ERROR,calendar.txt,2,update,start_date,2026-01-05,20260105,Write the date as YYYYMMDD.,${quoted(date)}`,
      `duplicate_key,ERROR,stops.txt,4,delete,,,,Delete the copy.,${quoted(key)}`,
      "",
    ].join("\r\n"),
  )
})

test("--fix writes a fixed copy of a directory, validates it and reports before and after", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  await writeFeed(feed)
  await mkdir(path.join(feed, "notes"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT, notices: LEFT_NOTICES })
  const result = await env.cli("validate", "feed", "--fix", "all", "--output", "fixed", "--date", "2026-03-01")
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.stderr, "")
  assert.deepEqual(await readFeed(path.join(env.root, "fixed")), FIXED_FEED)
  await rm(path.join(feed, "notes"), { recursive: true })
  assert.deepEqual(await readFeed(feed), FIX_FEED, "the feed is not changed")
  assert.deepEqual(result.stdout.split("\n"), [
    "Fixed feed: 4 edits in calendar.txt (1), stops.txt (1), trips.txt (2). Wrote fixed.",
    "Validated fixed for 2026-03-01 with the gtfs DuckDB extension",
    "",
    "severity  code                       before  after",
    "────────  ─────────────────────────  ──────  ─────",
    "ERROR     duplicate_key              1       0",
    "ERROR     invalid_date               2       1",
    "WARNING   missing_recommended_field  2       1",
    "INFO      unknown_column             1       1",
    "",
    "Before: 3 errors, 2 warnings, 1 info",
    "After:  1 error, 1 warning, 1 info",
    "",
  ])
  // The feed is validated and asked for its fixes, then the copy is validated for the same date.
  const runs = await env.runs()
  assert.deepEqual(runs.map(({ script }) => /FROM gtfs_validation_fixes\(\) ORDER BY filename, csv_row_number, step, field, notice::VARCHAR;/.test(script)), [true, false])
  const queries = await env.queries()
  assert.deepEqual(queries.map(({ directory, date }) => [path.basename(directory), date]), [["feed", "2026-03-01"], ["fixed", "2026-03-01"]])
  assert.equal(queries[1].files["calendar.txt"], FIXED_FEED["calendar.txt"])
  assert.deepEqual(await workDirectories(env), [])
  assert.deepEqual(await readdir(env.tmp), [])
})

test("--fix writes a fixed copy of a zip, with its other entries; the exit code is the copy's", async (t) => {
  const env = await setup(t)
  const feed = path.join(env.root, "feed")
  // The entry keeps the name it has in the zip.
  const { "calendar.txt": calendar, ...others } = FIX_FEED
  await writeFeed(feed, { ...others, "Calendar.txt": calendar })
  const zipped = await run("zip", ["-q", "-X", "../feed.zip", ...(await readdir(feed))], { cwd: feed })
  assert.equal(zipped.code, 0, zipped.stderr)
  const original = await readFile(path.join(env.root, "feed.zip"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT.slice(1), notices: [] })

  const json = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "fixed.zip", "--format", "json", "--date", "2026-03-01")
  assert.equal(json.code, 0, json.stderr)
  assert.equal(json.stderr, "Fixed feed.zip: 4 edits in calendar.txt (1), stops.txt (1), trips.txt (2). Wrote fixed.zip.\n")
  const { "calendar.txt": fixedCalendar, ...fixedOthers } = FIXED_FEED
  assert.deepEqual(await readZip(env, path.join(env.root, "fixed.zip")), { ...fixedOthers, "Calendar.txt": fixedCalendar })
  assert.ok(original.equals(await readFile(path.join(env.root, "feed.zip"))), "the feed is not changed")
  const report = JSON.parse(json.stdout)
  assert.equal(report.summary.gtfsInput, "fixed.zip")
  assert.deepEqual(report.summary.counts, { errors: 0, warnings: 1, infos: 1 })
  assert.deepEqual(report.fixes, {
    gtfsInput: "feed.zip",
    files: [{ filename: "calendar.txt", edits: 1 }, { filename: "stops.txt", edits: 1 }, { filename: "trips.txt", edits: 2 }],
    before: {
      counts: { errors: 3, warnings: 2, infos: 1 },
      notices: FIX_SUMMARY.map(({ code, severity, total_notices }) => ({ code, severity, totalNotices: total_notices })),
    },
  })

  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT, notices: LEFT_NOTICES })
  const csv = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "fixed-2.zip", "--format", "csv")
  assert.equal(csv.code, 1, csv.stderr)
  assert.match(csv.stdout, /^code,severity,filename,csv_row_number,notice\r\ninvalid_date,ERROR,calendar\.txt,3,[^\r\n]*\r\n$/)
  assert.deepEqual(await workDirectories(env), [])
  assert.deepEqual(await readdir(env.tmp), [])
})

test("--fix with codes makes only their fixes; without any to make, the copy is the feed", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: [] }, summary: FIX_SUMMARY })
  const result = await env.cli("validate", "feed", "--fix", "invalid_date, duplicate_key", "--output", "fixed")
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stdout, /^Fixed feed: no edits to make\. Wrote fixed\.\n/)
  assert.deepEqual(await readFeed(path.join(env.root, "fixed")), FIX_FEED)
  const [{ script }] = await env.runs()
  assert.match(script, /FROM gtfs_validation_fixes\(\) WHERE code IN \('invalid_date', 'duplicate_key'\) ORDER BY/)

  // A code without a fix is refused before the validation runs.
  const unknown = await env.cli("validate", "feed", "--fix", "invalid_date,unknown_column", "--output", "other")
  assert.equal(unknown.code, 2)
  assert.equal(unknown.stdout, "")
  assert.equal(unknown.stderr, "Validation failed: feed\nNo fix for unknown_column. The codes with a fix are duplicate_key, invalid_date, missing_recommended_field.\n")
  assert.equal((await env.runs()).length, 2)
  assert.ok(!(await readdir(env.root)).includes("other"))
})

test("--fix refuses an --output it cannot write before it validates, and never overwrites", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await writeFile(path.join(env.root, "feed.zip"), "PK\u0003\u0004")
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN } })
  const cases = [
    [["feed", "--fix", "all", "--output", "feed"], /feed already exists, and --fix never overwrites a feed/],
    [["feed.zip", "--fix", "all", "--output", "feed.zip"], /feed\.zip already exists/],
    [["feed", "--fix", "all", "--output", "fixed.zip"], /The fixed copy of a directory is a directory/],
    [["feed.zip", "--fix", "all", "--output", "fixed"], /The fixed copy of a zip is a zip/],
    [["feed", "--fix", "all", "--output", "no/fixed"], /The directory of --output no\/fixed does not exist/],
    [["none.zip", "--fix", "all", "--output", "fixed.zip"], /GTFS file not found/],
  ]
  for (const [args, expected] of cases) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    assert.match(result.stderr, expected, args.join(" "))
    assert.equal(result.stdout, "")
  }
  assert.deepEqual(await env.invocations(), [])
  assert.deepEqual(await readFeed(path.join(env.root, "feed")), FIX_FEED)
})

test("--fix leaves no copy when an edit does not fit the feed, or when it is stopped before it is written", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: [{ ...PLAN[0], csv_row_number: 9 }] } })
  const result = await env.cli("validate", "feed", "--fix", "all", "--output", "fixed")
  assert.equal(result.code, 2)
  assert.match(result.stderr, /No record ends on line 9: the file changed since it was validated/)
  const stopped = env.start("validate", "feed", "--fix", "all", "--output", "fixed")
  while ((await env.runs()).length < 2) await new Promise((resolve) => setTimeout(resolve, 20))
  stopped.child.kill("SIGTERM")
  await stopped.exited
  assert.deepEqual((await readdir(env.root)).filter((name) => name.includes("fix") && name !== "fixes-stdout.txt"), [])
  assert.deepEqual(await readFeed(path.join(env.root, "feed")), FIX_FEED)
})

test("--fixes and --fix say which gtfs extension they need when the loaded one has no fixes", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ statementsStderr: "Catalog Error: Table Function with name gtfs_validation_fixable_codes does not exist!\n", statementsExit: 1 })
  for (const args of [["--fixes"], ["--fix", "all", "--output", "fixed"]]) {
    const result = await env.cli("validate", "feed", ...args)
    assert.equal(result.code, 2)
    assert.match(result.stderr, /has no gtfs_validation_fixable_codes function: --fixes and --fix need the gtfs extension 1\.2\.0 or later/)
    assert.match(result.stderr, /the gtfs build from community \(GTFS_EXTENSION_REPOSITORY\) is older/)
    assert.doesNotMatch(result.stderr, /validation needs the gtfs extension/)
  }
  assert.ok(!(await readdir(env.root)).includes("fixed"))
})

test("--fixes, --fix and --output that do not go together exit 2 without running DuckDB", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const cases = [
    [["feed", "--fix", "all"], /add --output <file\.zip>, or --output <directory> for a directory/],
    [["feed", "--fix", "all", "--output"], /add --output/],
    [["feed", "--fix", "--output", "fixed"], /Use --fix all, or --fix with the codes to fix/],
    [["feed", "--fix", ",", "--output", "fixed"], /Use --fix all/],
    [["feed", "--fix=all", "--fix=", "--output", "fixed"], /Use --fix all/],
    [["feed", "--output", "fixed"], /--output is where --fix writes the fixed feed/],
    [["feed", "--fixes", "--fix", "all", "--output", "fixed"], /not both/],
    [["feed", "--fixes", "other"], /Usage: gtfs-tools validate .*\[--fixes \| --fix <all\|code,…> --output <file\.zip\|directory>\]/],
    [["--rules", "--fixes"], /takes no feed and no flag but --format/],
  ]
  for (const [args, expected] of cases) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    assert.match(result.stderr, expected, args.join(" "))
    assert.equal(result.stdout, "", args.join(" "))
  }
  assert.deepEqual(await env.invocations(), [])
  const help = (await env.cli("help", "validate")).stdout
  for (const text of ["--fixes  ", "--fix all  ", "--fix <code,…>", "--output <path>", "--fixes and --fix need 1.2.0 or later"]) assert.ok(help.includes(text), text)
})

// ---------------------------------------------------------------- --output and the flags, after the review

test("--fix never replaces an --output that appears while the feed validates: a file, an empty directory, a directory with a file", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await makeZip(env.root, "feed.zip", FIX_FEED)
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT, notices: LEFT_NOTICES })
  for (const [feed, what, output] of [["feed.zip", "file", "raced.zip"], ["feed", "dir", "raced-empty"], ["feed", "dirfile", "raced-full"]]) {
    const target = path.join(env.root, output)
    const result = await env.cli("validate", feed, "--fix", "all", "--output", output, { FAKE_CREATE: JSON.stringify([what, target]) })
    assert.equal(result.code, 2, `${output}: ${result.stderr}`)
    assert.match(result.stderr, new RegExp(`${output} already exists, and --fix never overwrites a feed`))
    assert.equal(result.stdout, "")
    if (what === "file") assert.equal(await readFile(target, "utf8"), "PRECIOUS")
    else assert.deepEqual(await readdir(target), what === "dir" ? [] : ["PRECIOUS"])
  }
  assert.deepEqual(await workDirectories(env), [])
  assert.deepEqual(await readFeed(path.join(env.root, "feed")), FIX_FEED)
})

test("--fix refuses a dangling link at --output and a control character in it, before it validates", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await makeZip(env.root, "feed.zip", FIX_FEED)
  await symlink(path.join(env.root, "nowhere", "target.zip"), path.join(env.root, "dangling.zip"))
  await symlink(path.join(env.root, "nowhere", "target"), path.join(env.root, "dangling"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN } })
  for (const [args, expected] of [
    [["feed.zip", "--fix", "all", "--output", "dangling.zip"], /dangling\.zip already exists/],
    [["feed", "--fix", "all", "--output", "dangling"], /dangling already exists/],
    [["feed", "--fix", "all", "--output", "new\nline"], /The path of --output has a control character/],
    [["feed.zip", "--fix", "all", "--output", "new\u001b.zip"], /The path of --output has a control character/],
  ]) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    assert.match(result.stderr, expected)
  }
  assert.equal(await readlink(path.join(env.root, "dangling.zip")), path.join(env.root, "nowhere", "target.zip"))
  assert.deepEqual((await readdir(env.root)).filter((name) => name.startsWith("new")), [])
  assert.deepEqual(await env.invocations(), [])
})

test("--fix keeps the copy when only its validation fails, and says where it is", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await mkdir(path.join(env.root, "out"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN } })
  const result = await env.cli("validate", "feed", "--fix", "all", "--output", "out/kept", { FAKE_FAIL_FOR: "kept" })
  assert.equal(result.code, 2)
  assert.match(result.stderr, /Fixed feed: 4 edits in calendar\.txt \(1\), stops\.txt \(1\), trips\.txt \(2\)\. Wrote out\/kept\. It could not be validated: /)
  assert.equal((await readFeed(path.join(env.root, "out/kept")))["calendar.txt"], FIXED_FEED["calendar.txt"])
})

test("--fix writes a zip where hard links do not work, and leaves none when the disk is full or it is stopped while it is written", async (t) => {
  const env = await setup(t)
  const hook = path.join(env.root, "hook.cjs")
  await writeFile(hook, HOOK)
  await makeZip(env.root, "feed.zip", FIX_FEED)
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT.slice(1), notices: [] })
  const hooked = { NODE_OPTIONS: `--require ${hook}`, FAKE_NO_LINKS: "1" }

  const written = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "fixed.zip", hooked)
  assert.equal(written.code, 0, written.stderr)
  assert.deepEqual(await readZip(env, path.join(env.root, "fixed.zip")), FIXED_FEED)

  const raced = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "raced.zip", {
    ...hooked,
    FAKE_CREATE: JSON.stringify(["file", path.join(env.root, "raced.zip")]),
  })
  assert.equal(raced.code, 2)
  assert.match(raced.stderr, /raced\.zip already exists, and --fix never overwrites a feed/)
  assert.equal(await readFile(path.join(env.root, "raced.zip"), "utf8"), "PRECIOUS")

  const full = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "full.zip", { ...hooked, FAKE_DISK_FULL: path.join(await realpath(env.root), "full.zip") })
  assert.equal(full.code, 2)
  assert.match(full.stderr, /ENOSPC: no space left on device/)
  assert.ok(!(await readdir(env.root)).includes("full.zip"), "no part of the zip is left")

  // Ctrl-C, kill and a closed terminal.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const output = `stopped-${signal}.zip`
    const stopped = await env.cli("validate", "feed.zip", "--fix", "all", "--output", output, { ...hooked, FAKE_INTERRUPT: path.join(await realpath(env.root), output), FAKE_SIGNAL: signal })
    assert.equal(stopped.signal, signal, stopped.stderr)
    assert.ok(!(await readdir(env.root)).includes(output), `${signal}: no part of the zip is left`)
    assert.deepEqual(await workDirectories(env), [], signal)
  }

  // Once it is whole it stays, also when its validation is stopped.
  const before = (await env.runs()).length
  const late = env.start("validate", "feed.zip", "--fix", "all", "--output", "late.zip", { ...hooked, FAKE_DUCKDB_HANG: "copy" })
  while ((await env.runs()).length < before + 2) await new Promise((resolve) => setTimeout(resolve, 20))
  late.child.kill("SIGINT")
  assert.deepEqual(await late.exited, { code: null, signal: "SIGINT" })
  assert.deepEqual(await readZip(env, path.join(env.root, "late.zip")), FIXED_FEED)
  assert.deepEqual(await workDirectories(env), [])
})

test("--fix makes a copy of a read-only zip, which stays as it is", async (t) => {
  const env = await setup(t)
  const feed = await makeZip(env.root, "feed.zip", FIX_FEED)
  await chmod(feed, 0o444)
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT.slice(1), notices: [] })
  const result = await env.cli("validate", "feed.zip", "--fix", "all", "--output", "fixed.zip")
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(await readZip(env, path.join(env.root, "fixed.zip")), FIXED_FEED)
  assert.equal((await stat(path.join(env.root, "fixed.zip"))).mode & 0o200, 0o200, "the copy can be changed")
  assert.equal((await stat(feed)).mode & 0o777, 0o444)
  assert.deepEqual(await readZip(env, feed), FIX_FEED)
})

test("--fix leaves a whole directory or none when Ctrl-C comes as it is put in place", async (t) => {
  const env = await setup(t)
  const hook = path.join(env.root, "hook.cjs")
  await writeFile(hook, HOOK)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT.slice(1), notices: [] })
  const target = path.join(await realpath(env.root), "stopped")
  const stopped = await env.cli("validate", "feed", "--fix", "all", "--output", "stopped", { NODE_OPTIONS: `--require ${hook}`, FAKE_INTERRUPT: target })
  assert.equal(stopped.signal, "SIGINT", stopped.stderr)
  if ((await readdir(env.root)).includes("stopped")) assert.deepEqual(await readFeed(target), FIXED_FEED)
  assert.deepEqual(await workDirectories(env), [])
})

test("--fix refuses an --output whose name is too long or whose directory is read-only, before it validates", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const locked = path.join(env.root, "locked")
  await mkdir(locked)
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN } })
  await writeFile(path.join(env.root, "file"), "")
  const cases = [["x".repeat(300), /name too long/i], ["file/fixed", /not a directory/i]]
  // Root can write anywhere.
  if (process.getuid?.() !== 0) cases.push(["locked/fixed", /The directory of --output locked\/fixed cannot be written to/])
  await chmod(locked, 0o555)
  try {
    for (const [output, expected] of cases) {
      const result = await env.cli("validate", "feed", "--fix", "all", "--output", output)
      assert.equal(result.code, 2, `${output}: ${result.stderr}`)
      assert.match(result.stderr, expected)
    }
  } finally {
    await chmod(locked, 0o755)
  }
  assert.deepEqual(await env.invocations(), [])
})

test("--fixes shows line breaks and tabs of a value as escapes, and quotes a value with a space at either end", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  const example = (old_value, new_value) => JSON.stringify({ filename: "stops.txt", csv_row_number: 9, action: "update", field: "stop_name", old_value, new_value })
  const code = (name, old_value, new_value) => ({ code: name, severity: "WARNING", edits: 1, notices: 1, example: example(old_value, new_value) })
  await env.respond({
    fixable: FIXABLE,
    before: {
      summary: FIX_SUMMARY,
      fixes: [
        code("new_line_in_value", "Broken\r\nStop\tX", "Broken Stop X"),
        code("leading_or_trailing_whitespaces", "  Stop ", "Stop"),
        code("long", `${" ".repeat(2)}${"abcd ".repeat(12)}`, "x"),
      ],
    },
  })
  const result = await env.cli("validate", "feed", "--fixes")
  assert.equal(result.code, 1, result.stderr)
  const lines = result.stdout.split("\n")
  assert.match(lines[4], /^WARNING +new_line_in_value +1 of 1 +1 +stops\.txt line 9, stop_name: Broken\\r\\nStop\\tX → Broken Stop X$/)
  assert.match(lines[5], /^WARNING +leading_or_trailing_whitespaces +1 of 1 +1 +stops\.txt line 9, stop_name: "  Stop " → Stop$/)
  assert.match(lines[6], /: "  abcd abcd abcd abcd abcd abcd abcd ab…" → x$/)
  assert.ok(!/[\r\t]/.test(result.stdout), "no raw tab or carriage return")
  assert.equal(lines.filter((line) => /^(WARNING|ERROR)/.test(line)).length, 3, "every row stays on one line")
})

test("--fix refuses an unknown code next to all, joins a repeated --fix, and refuses a repeated --output and an empty --fix", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: [] }, summary: FIX_SUMMARY })
  const unknown = await env.cli("validate", "feed", "--fix", "all,bogus", "--output", "never")
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /No fix for bogus\. The codes with a fix are/)
  const joined = await env.cli("validate", "feed", "--fix", "invalid_date", "--fix", "duplicate_key", "--output", "joined")
  assert.equal(joined.code, 1, joined.stderr)
  assert.match((await env.runs()).at(0).script, /WHERE code IN \('invalid_date', 'duplicate_key'\)/)
  const before = (await env.invocations()).length
  for (const [args, expected] of [
    [["feed", "--fix", "all", "--output", "a", "--output", "b"], /Give --output once/],
    [["feed", "--fix", "all", "--output=a", "--output", "b"], /Give --output once/],
    [["feed", "--fix", "all", "--output", "a", "--output"], /Give --output once/],
    [["feed", "--fix", "", "--output", "fixed"], /Use --fix all, or --fix with the codes to fix/],
    [["feed", "--fix", "", "--fix", "all", "--output", "fixed"], /Use --fix all, or --fix with the codes to fix/],
  ]) {
    const result = await env.cli("validate", ...args)
    assert.equal(result.code, 2, args.join(" "))
    assert.match(result.stderr, expected, args.join(" "))
    assert.doesNotMatch(result.stderr, /^Usage:/)
  }
  assert.equal((await env.invocations()).length, before, "refused before DuckDB runs")
  assert.deepEqual((await readdir(env.root)).filter((name) => ["never", "a", "b"].includes(name)), [])
})

test("--fix prints the warnings about the zip once, not once for the feed and once for its copy", async (t) => {
  const env = await setup(t)
  const zipPath = await writeRawZip(env.root, "feed.zip", [
    ["stops.txt", FIX_FEED["stops.txt"]],
    ["Stops.txt", "stop_id\nX\n"],
    ["calendar.txt", FIX_FEED["calendar.txt"]],
    ["trips.txt", FIX_FEED["trips.txt"]],
    ["old/agency.txt", "agency\n"],
  ])
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: PLAN }, summary: LEFT.slice(1), notices: [] })
  const result = await env.cli("validate", zipPath, "--fix", "all", "--output", "fixed.zip")
  // The folder is the validator's ERROR, so the exit code is 1.
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.stderr.split("Not validated, in a folder of the zip").length - 1, 1, result.stderr)
  assert.equal(result.stderr.split("Not validated, an earlier entry has the same name").length - 1, 1, result.stderr)
})

test("the edits come ordered by file, row, step, field and notice in both queries", async (t) => {
  const env = await setup(t)
  await writeFeed(path.join(env.root, "feed"))
  await env.respond({ fixable: FIXABLE, before: { summary: FIX_SUMMARY, fixes: [] } })
  await env.cli("validate", "feed", "--fixes", "--format", "json")
  await env.cli("validate", "feed", "--fix", "all", "--output", "ordered")
  const scripts = (await env.runs()).map(({ script }) => script)
  const order = " ORDER BY filename, csv_row_number, step, field, notice::VARCHAR;"
  assert.ok(scripts[0].includes(`FROM gtfs_validation_fixes()${order}`), scripts[0])
  assert.ok(scripts[1].includes(`FROM gtfs_validation_fixes()${order}`), scripts[1])
})
