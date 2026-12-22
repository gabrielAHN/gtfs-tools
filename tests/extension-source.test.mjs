// Acceptance contract: without GTFS_EXTENSION_REPOSITORY the CLI loads the gtfs 1.1.0 build it pins
// (pinned-gtfs.test.mjs covers the download and checks); "community" installs from the DuckDB community
// repository; and DuckDB child processes never run in DuckDB 2.0 agent mode.
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

const bundleRunner = async (directory) => {
  const outfile = path.join(directory, "runner.mjs")
  await build({
    entryPoints: [new URL("../src/duckdb/runner.ts", import.meta.url).pathname],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
  })
  return outfile
}

const withEnv = (t, values) => {
  const previous = {}
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

// A fake DuckDB CLI that answers the version and platform question with `engine` and logs its argv.
const fakeEngine = async (directory, engine) => {
  const calls = path.join(directory, "engine-calls.jsonl")
  const file = path.join(directory, "fake-engine.mjs")
  await writeFile(
    file,
    `#!/usr/bin/env node\nimport { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n")\nprocess.stdout.write(${JSON.stringify(JSON.stringify([engine]))})\n`,
  )
  await chmod(file, 0o755)
  return { file, calls: async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)) }
}

test("without GTFS_EXTENSION_REPOSITORY the source is the pinned gtfs build, which the dashboard does not install", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-extension-source-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runnerPath = await bundleRunner(directory)
  const dbPath = path.join(directory, "missing", "gtfs.duckdb")

  withEnv(t, { GTFS_EXTENSION_REPOSITORY: undefined })
  const unset = await import(`${pathToFileURL(runnerPath).href}?case=pinned`)
  assert.equal(unset.configuredExtensionRepository(), "release")
  assert.equal(await unset.getNativeExtensionRepository(dbPath), "release")
  assert.equal(unset.clientExtensionRepository("release"), undefined)
  assert.equal(unset.clientExtensionRepository("community"), "community")
  assert.equal(unset.clientExtensionRepository("https://example.test/ext"), "https://example.test/ext")
  process.env.GTFS_EXTENSION_REPOSITORY = "release"
  assert.equal(unset.configuredExtensionRepository(), "release")
})

test("the pinned build needs DuckDB v2.0.0 and a pinned platform, checked before any download", async (t) => {
  const cases = [
    { name: "old", engine: { version: "v1.4.3", platform: "osx_arm64" }, message: /built for DuckDB v2\.0\.0, and the DuckDB CLI is v1\.4\.3/ },
    { name: "platform", engine: { version: "v2.0.0", platform: "plan9_amd64" }, message: /no gtfs 1\.1\.0 build for the DuckDB platform plan9_amd64[\s\S]*GTFS_EXTENSION_REPOSITORY=community/ },
    { name: "proto", engine: { version: "v2.0.0", platform: "constructor" }, message: /no gtfs 1\.1\.0 build for the DuckDB platform constructor/ },
  ]
  withEnv(t, { GTFS_EXTENSION_REPOSITORY: undefined, DUCKDB_BIN: undefined, HOME: undefined })
  for (const { name, engine, message } of cases) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-extension-source-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const runnerPath = await bundleRunner(directory)
    const fake = await fakeEngine(directory, engine)
    process.env.DUCKDB_BIN = fake.file
    process.env.HOME = directory
    const runner = await import(`${pathToFileURL(runnerPath).href}?case=engine-${name}`)
    await assert.rejects(runner.extensionStartupArgs(path.join(directory, "gtfs.duckdb")), message, name)
    await assert.rejects(runner.defaultExtensionStartup(), message, name)
    // DuckDB is asked its version and platform once per process, and never asked to load anything.
    const calls = await fake.calls()
    assert.equal(calls.length, 1, name)
    for (const call of calls) assert.deepEqual(call.slice(0, 2), ["-json", ":memory:"], name)
    assert.ok(!calls.flat().some((arg) => /LOAD|INSTALL|-unsigned/.test(arg)), name)
  }
})

test("the CLI runner's guidance for the pinned build names DuckDB v2.0.0 and GTFS_EXTENSION_REPOSITORY=community", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-extension-source-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runnerPath = await bundleRunner(directory)
  const fake = path.join(directory, "fake-duckdb.mjs")
  await writeFile(fake, `#!/usr/bin/env node\nprocess.stderr.write("IO Error: Extension \\"/x/gtfs.duckdb_extension\\" could not be loaded because its signature is either missing or invalid\\n")\nprocess.exitCode = 1\n`)
  await chmod(fake, 0o755)
  withEnv(t, { DUCKDB_BIN: fake, GTFS_EXTENSION_REPOSITORY: undefined })
  const runner = await import(`${pathToFileURL(runnerPath).href}?case=pinned-guidance`)
  await assert.rejects(runner.runDuckDb([":memory:", "-c", "SELECT 1"]), (error) => {
    assert.match(error.message, /pinned gtfs 1\.1\.0 build \(checked by SHA-256, loaded with duckdb -unsigned\)/)
    assert.match(error.message, /DuckDB v2\.0\.0 CLI/)
    assert.match(error.message, /GTFS_EXTENSION_REPOSITORY=community/)
    assert.doesNotMatch(error.message, /FORCE INSTALL/)
    return true
  })
})

test("GTFS_EXTENSION_REPOSITORY=community or a URL installs gtfs from that repository", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-extension-source-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runnerPath = await bundleRunner(directory)
  const dbPath = path.join(directory, "missing", "gtfs.duckdb")

  withEnv(t, { GTFS_EXTENSION_REPOSITORY: "community" })
  const explicit = await import(`${pathToFileURL(runnerPath).href}?case=explicit`)
  assert.deepEqual(await explicit.extensionStartupArgs(dbPath), [
    "-cmd",
    "INSTALL gtfs FROM community",
    "-cmd",
    "LOAD gtfs",
  ])

  process.env.GTFS_EXTENSION_REPOSITORY = "https://example.test/extensions"
  const custom = await import(`${pathToFileURL(runnerPath).href}?case=custom`)
  assert.deepEqual(await custom.extensionStartupArgs(dbPath), [
    "-cmd",
    "INSTALL gtfs FROM 'https://example.test/extensions'",
    "-cmd",
    "LOAD gtfs",
  ])
})

test("DuckDB child processes run without AI_AGENT", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-viz-agent-env-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runnerPath = await bundleRunner(directory)
  const envLog = path.join(directory, "env.json")
  const fakeDuckDb = path.join(directory, "fake-duckdb.mjs")
  await writeFile(
    fakeDuckDb,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(envLog)}, JSON.stringify({ AI_AGENT: process.env.AI_AGENT ?? null, KEEP: process.env.GTFS_VIZ_TEST_KEEP ?? null }))\nprocess.stdout.write("[]")\n`,
  )
  await chmod(fakeDuckDb, 0o755)
  withEnv(t, { DUCKDB_BIN: fakeDuckDb, AI_AGENT: "1", GTFS_VIZ_TEST_KEEP: "kept" })
  const runner = await import(`${pathToFileURL(runnerPath).href}?case=agent`)
  await runner.runDuckDb([":memory:", "-c", "SELECT 1"])
  assert.deepEqual(JSON.parse(await readFile(envLog, "utf8")), { AI_AGENT: null, KEEP: "kept" })
})
