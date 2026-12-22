// `gtfs-tools query` runs its SQL in one DuckDB -json process. With several statements DuckDB prints one JSON array
// per statement that returns rows, and query gives the last one's rows. Only an error installing or loading the gtfs
// extension gets the install guidance, not an SQL error that names a gtfs table or function.
import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

let loads = 0

// The runner bundled with DUCKDB_BIN (read when the module loads) set to a fake DuckDB CLI that prints `stdout` and
// `stderr` and exits with `code`, whatever it is asked; GTFS_EXTENSION_REPOSITORY unset (community).
const loadRunner = async (t, { stdout = "", stderr = "", code = 0 } = {}) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-query-runner-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fake = path.join(directory, "fake-duckdb.mjs")
  await writeFile(
    fake,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)})\nprocess.stderr.write(${JSON.stringify(stderr)})\nprocess.exitCode = ${code}\n`,
  )
  await chmod(fake, 0o755)
  const outfile = path.join(directory, "runner.mjs")
  await build({ entryPoints: [new URL("../src/duckdb/runner.ts", import.meta.url).pathname], outfile, bundle: true, format: "esm", platform: "node" })
  const previous = { DUCKDB_BIN: process.env.DUCKDB_BIN, GTFS_EXTENSION_REPOSITORY: process.env.GTFS_EXTENSION_REPOSITORY }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DUCKDB_BIN = fake
  delete process.env.GTFS_EXTENSION_REPOSITORY
  const runner = await import(`${pathToFileURL(outfile).href}?load=${++loads}`)
  return { runner, dbPath: path.join(directory, "db.duckdb") }
}

test("lastJsonResult keeps the last statement's rows, empty results and brackets inside strings included", async (t) => {
  const { runner } = await loadRunner(t)
  assert.deepEqual(runner.lastJsonResult(""), [])
  assert.deepEqual(runner.lastJsonResult('[{"a":1}]\n'), [{ a: 1 }])
  assert.deepEqual(runner.lastJsonResult('[{"a":1}]\n[{"b":2},\n{"b":3}]\n'), [{ b: 2 }, { b: 3 }])
  assert.deepEqual(runner.lastJsonResult('[{"a":1}]\n[]\n'), [])
  assert.deepEqual(runner.lastJsonResult('[{"s":"x]["}]\n[{"t":"\\"]}"}]\n'), [{ t: '"]}' }])
  assert.throws(() => runner.lastJsonResult('[{"a":1}'), SyntaxError)
})

test("query --sql with a PRAGMA then a SELECT gives the SELECT's rows", async (t) => {
  const { runner, dbPath } = await loadRunner(t, {
    stdout: '[{"severity":"ERROR","code":"missing_required_field","total_notices":1}]\n[{"code":"missing_required_field","filename":"stops.txt"}]\n',
  })
  const rows = await runner.queryRows(dbPath, "PRAGMA gtfs_validate('feed'); SELECT * FROM gtfs_validation_notices")
  assert.deepEqual(rows, [{ code: "missing_required_field", filename: "stops.txt" }])
})

test("an SQL error naming a gtfs table gets no install guidance", async (t) => {
  const { runner, dbPath } = await loadRunner(t, {
    stderr: "Catalog Error: Table with name gtfs_validation_notices does not exist!\n",
    code: 1,
  })
  await assert.rejects(runner.queryRows(dbPath, "SELECT count(*) FROM gtfs_validation_notices"), (error) => {
    assert.match(error.message, /gtfs_validation_notices does not exist/)
    assert.doesNotMatch(error.message, /gtfs execution failed|installs from|No fallback/)
    return true
  })
})

// DuckDB 1.4.3's own error for a gtfs build made for DuckDB 2.0.0: it names no "extension".
test("a gtfs build for another DuckDB version gets the install guidance", async (t) => {
  const { runner, dbPath } = await loadRunner(t, {
    stderr:
      "Invalid Input Error: Failed to load 'gtfs', The file was built specifically for DuckDB version 'v2.0.0' and can only be loaded with that version of DuckDB. (this version of DuckDB is 'v1.4.3')\n",
    code: 1,
  })
  await assert.rejects(
    runner.queryRows(dbPath, "SELECT 1"),
    /gtfs execution failed: Invalid Input Error: Failed to load 'gtfs'[\s\S]*community builds need a DuckDB v2\.0\.0 CLI/,
  )
})

test("an error installing the gtfs extension gets the install guidance", async (t) => {
  const { runner, dbPath } = await loadRunner(t, { stderr: 'IO Error: Failed to download extension "gtfs" at URL\n', code: 1 })
  await assert.rejects(
    runner.queryRows(dbPath, "SELECT 1"),
    /gtfs execution failed: IO Error: Failed to download extension "gtfs"[\s\S]*installs from the DuckDB community repository/,
  )
})
