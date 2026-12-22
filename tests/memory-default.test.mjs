// Without a valid GTFS_VIZ_DUCKDB_MEMORY_LIMIT no session sets memory_limit, so DuckDB's own default
// (80% of RAM) applies; a valid value is set as is. The dashboard/import runner uses the same session SQL.
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

const bundle = async (directory, entry, name) => {
  const outfile = path.join(directory, name)
  await build({ entryPoints: [new URL(entry, import.meta.url).pathname], outfile, bundle: true, format: "esm", platform: "node" })
  return outfile
}

const withEnv = async (t, values, fn) => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return fn()
}

test("the session SQL sets memory_limit only for a valid GTFS_VIZ_DUCKDB_MEMORY_LIMIT", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-memory-default-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = await bundle(directory, "../src/duckdb/config.ts", "config.mjs")
  const load = (name, value) =>
    withEnv(t, { GTFS_VIZ_DUCKDB_MEMORY_LIMIT: value, GTFS_VIZ_DUCKDB_TEMP_DIRECTORY: undefined }, () =>
      import(`${pathToFileURL(configPath).href}?case=${name}`),
    )

  const unset = await load("unset", undefined)
  const unsetSql = unset.buildDuckDbSessionSql("/x/db.duckdb")
  assert.doesNotMatch(unsetSql, /memory_limit/, unsetSql)
  assert.match(unsetSql, /^SET threads = \d+;\nSET preserve_insertion_order = false;\nSET temp_directory = '\/x\/db\.duckdb\.tmp';$/, unsetSql)
  assert.equal(unset.duckDbMemoryLimit, undefined)

  const set = await load("set", "3GB")
  assert.match(set.buildDuckDbSessionSql("/x/db.duckdb"), /^SET threads = \d+;\nSET memory_limit = '3GB';\nSET preserve_insertion_order = false;/)
  assert.equal(set.duckDbMemoryLimit, "3GB")

  for (const [name, bad] of [["junk", "lots"], ["empty", ""], ["blank", "   "], ["unit", "3 parsecs"]]) {
    const invalid = await load(name, bad)
    assert.doesNotMatch(invalid.buildDuckDbSessionSql("/x/db.duckdb"), /memory_limit/, `${JSON.stringify(bad)}`)
    assert.equal(invalid.duckDbMemoryLimit, undefined, JSON.stringify(bad))
  }
})

test("the dashboard/import runner sends the same session SQL: no memory_limit by default, the override when set", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-memory-runner-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runnerPath = await bundle(directory, "../src/duckdb/runner.ts", "runner.mjs")
  const log = path.join(directory, "argv.json")
  const fake = path.join(directory, "fake-duckdb.mjs")
  await writeFile(
    fake,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)))\nprocess.stdout.write("[]")\n`,
  )
  await chmod(fake, 0o755)
  const sqlOf = async (name, limit) => {
    // The fake answers "[]" to every process, so gtfs comes from the community repository (startup INSTALL), not
    // the pinned build, whose startup first asks DuckDB its version and platform.
    await withEnv(t, { DUCKDB_BIN: fake, GTFS_VIZ_DUCKDB_MEMORY_LIMIT: limit, GTFS_VIZ_DUCKDB_TEMP_DIRECTORY: undefined, GTFS_EXTENSION_REPOSITORY: "community" }, async () => {
      const runner = await import(`${pathToFileURL(runnerPath).href}?case=${name}`)
      await runner.queryRows(path.join(directory, "db.duckdb"), "SELECT 1;")
    })
    const argv = JSON.parse(await readFile(log, "utf8"))
    return argv[argv.indexOf("-c", argv.indexOf(path.join(directory, "db.duckdb"))) + 1]
  }
  const defaults = await sqlOf("default", undefined)
  assert.match(defaults, /^SET threads = \d+;/, defaults)
  assert.doesNotMatch(defaults, /memory_limit/, defaults)
  assert.ok(defaults.endsWith("SELECT 1;"), defaults)
  assert.match(await sqlOf("override", "3GB"), /SET memory_limit = '3GB';/)
})
