// The default gtfs source end to end with a real DuckDB v2.0.0 CLI: the runner asks DuckDB its version and
// platform, finds the pinned gtfs 1.1.0 build in ~/.gtfs-viz-cli (GTFS_EXTENSION, which must be that build, is
// copied there, so nothing is downloaded), installs and loads spatial in a DuckDB process without -unsigned, and
// only then starts the -unsigned processes that load gtfs by path, which never install an extension. Needs
// DUCKDB_BIN (v2.0.0), GTFS_EXTENSION (the pinned build for its platform) and GTFS_DEPENDENCY_CACHE (spatial).
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { build } from "esbuild"

// DuckDB 2.0 prints errors as JSON in agent mode (AI_AGENT set), as the runner's own child processes never see.
const duckdbEnv = () => {
  const env = { ...process.env }
  delete env.AI_AGENT
  return env
}
const execFileAsync = (file, args) => promisify(execFile)(file, args, { env: duckdbEnv() })
const sha256 = async (file) => createHash("sha256").update(await readFile(file)).digest("hex")

test("the pinned gtfs build loads with spatial checked first and no INSTALL in an -unsigned process", async (t) => {
  const duckdb = process.env.DUCKDB_BIN || "duckdb"
  if (!process.env.GTFS_EXTENSION || !process.env.GTFS_DEPENDENCY_CACHE) {
    t.skip("Set GTFS_EXTENSION to the pinned gtfs 1.1.0 build and GTFS_DEPENDENCY_CACHE to a DuckDB extension directory with spatial")
    return
  }
  let engine
  try {
    const { stdout } = await execFileAsync(duckdb, ["-noheader", "-list", ":memory:", "-c", "SELECT version() || ' ' || platform FROM pragma_platform()"])
    const [version, platform] = stdout.trim().split(" ")
    engine = { version, platform }
  } catch (error) {
    if (error?.code === "ENOENT") {
      t.skip(`DuckDB CLI is unavailable at ${JSON.stringify(duckdb)}`)
      return
    }
    throw error
  }

  const directory = await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-pinned-startup-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outfile = path.join(directory, "runner.mjs")
  await build({ entryPoints: [new URL("../src/duckdb/runner.ts", import.meta.url).pathname], outfile, bundle: true, format: "esm", platform: "node" })
  const pinnedModule = path.join(directory, "pinned.mjs")
  await build({ entryPoints: [new URL("../src/duckdb/pinned-gtfs.ts", import.meta.url).pathname], outfile: pinnedModule, bundle: true, format: "esm", platform: "node" })
  const { PINNED_GTFS_BUILDS, PINNED_GTFS_DUCKDB } = await import(pathToFileURL(pinnedModule).href)
  assert.equal(engine.version, PINNED_GTFS_DUCKDB, "DUCKDB_BIN is the DuckDB the build is pinned for")
  assert.ok(Object.hasOwn(PINNED_GTFS_BUILDS, engine.platform), `a pinned build exists for ${engine.platform}`)
  assert.equal(await sha256(process.env.GTFS_EXTENSION), PINNED_GTFS_BUILDS[engine.platform].sha256, "GTFS_EXTENSION is the pinned build")

  // HOME holds the pinned file as the CLI would have downloaded it; DuckDB's extension directory holds only spatial.
  const home = path.join(directory, "home")
  const pinnedFile = path.join(home, ".gtfs-viz-cli", "extensions", "gtfs-1.1.0", engine.version, engine.platform, "gtfs.duckdb_extension")
  await mkdir(path.dirname(pinnedFile), { recursive: true })
  await copyFile(process.env.GTFS_EXTENSION, pinnedFile)
  const extensions = path.join(directory, "ext")
  const platformDirectory = path.join(extensions, engine.version, engine.platform)
  await mkdir(platformDirectory, { recursive: true })
  for (const name of ["spatial.duckdb_extension", "spatial.duckdb_extension.info"]) {
    await copyFile(path.join(process.env.GTFS_DEPENDENCY_CACHE, engine.version, engine.platform, name), path.join(platformDirectory, name))
  }

  // A DUCKDB_BIN that logs each argv and runs the real CLI on that extension directory.
  const calls = path.join(directory, "calls.jsonl")
  const wrapper = path.join(directory, "duckdb-wrapper.mjs")
  await writeFile(
    wrapper,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n")
const result = spawnSync(${JSON.stringify(duckdb)}, ["-cmd", ${JSON.stringify(`SET extension_directories=['${extensions}']`)}, ...args], { stdio: "inherit" })
process.exit(result.status ?? 1)
`,
  )
  await chmod(wrapper, 0o755)

  const previous = { DUCKDB_BIN: process.env.DUCKDB_BIN, HOME: process.env.HOME, GTFS_EXTENSION_REPOSITORY: process.env.GTFS_EXTENSION_REPOSITORY }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DUCKDB_BIN = wrapper
  process.env.HOME = home
  delete process.env.GTFS_EXTENSION_REPOSITORY

  const runner = await import(pathToFileURL(outfile).href)
  const dbPath = path.join(directory, "data", "gtfs.duckdb")
  await mkdir(path.dirname(dbPath))
  const readCalls = async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))

  // A spatial whose signature does not match (its last byte flipped) stops the command before any -unsigned process.
  const spatial = path.join(platformDirectory, "spatial.duckdb_extension")
  const good = await readFile(spatial)
  const tampered = Buffer.from(good)
  tampered[tampered.length - 1] ^= 1
  await writeFile(spatial, tampered)
  await assert.rejects(runner.executeRows(dbPath, "SELECT 1 AS one"), (error) => {
    assert.match(error.message, /signature is either missing or invalid/)
    assert.match(error.message, /Nothing was loaded unchecked/)
    assert.match(error.message, /FORCE INSTALL spatial/)
    assert.doesNotMatch(error.message, /-unsigned parameter/)
    return true
  })
  const failed = await readCalls()
  assert.ok(!failed.some((args) => args.includes("-unsigned")), JSON.stringify(failed))
  assert.ok(!failed.flat().some((arg) => /INSTALL/.test(arg)), "a spatial that fails the check is not reinstalled")
  assert.deepEqual(await readFile(spatial), tampered, "the installed spatial is left as it is")

  // With the checked spatial back, the same process checks it again, then loads gtfs.
  await writeFile(spatial, good)
  // executeRows creates the database (queryRows opens it read-only).
  const [row] = await runner.executeRows(
    dbPath,
    // As the import and the dashboard do: LOAD spatial (installed and checked by the signed process).
    "LOAD spatial; SELECT (SELECT count(*) FROM gtfs_validation_rules()) AS rules, ST_AsText(ST_Point(1, 2)) AS point",
  )
  assert.ok(Number(row.rules) > 100, `gtfs 1.1.0 lists its rules: ${JSON.stringify(row)}`)
  assert.equal(row.point, "POINT (1 2)")
  await runner.queryRows(dbPath, "SELECT 1 AS one")

  const argv = await readCalls()
  const unsigned = argv.filter((args) => args.includes("-unsigned"))
  const signed = argv.filter((args) => !args.includes("-unsigned"))
  // The version probe (once), the failed check, then the check that passed: spatial is installed, so it is only
  // loaded, with its signature checked.
  assert.equal(signed.length, 3, JSON.stringify(signed))
  assert.ok(signed[0].some((arg) => /SELECT version\(\)/.test(arg)))
  assert.ok(signed[1].includes("LOAD spatial;") && signed[2].includes("LOAD spatial;"), JSON.stringify(signed))
  assert.ok(argv.indexOf(signed[2]) < argv.indexOf(unsigned[0]), "spatial is checked before the first -unsigned process")
  assert.equal(unsigned.length, 2)
  for (const args of unsigned) {
    assert.doesNotMatch(args.join("\n"), /INSTALL/)
    const load = args.indexOf(`LOAD '${pinnedFile}'`)
    assert.ok(args.indexOf("SET autoinstall_known_extensions = false") < load, "autoinstall is off before gtfs loads")
    assert.ok(args.findIndex((arg) => arg.startsWith("SET custom_extension_repository")) < load, "INSTALL has no repository")
  }
  // An INSTALL in an -unsigned process (the dashboard's, when LOAD spatial finds none) fails without downloading.
  const empty = path.join(directory, "empty-ext")
  await mkdir(empty)
  const from = unsigned[0].indexOf("-unsigned")
  const startup = unsigned[0].slice(from, from + 7)
  assert.equal(startup.at(-1), `LOAD '${pinnedFile}'`)
  const install = await execFileAsync(duckdb, [...startup, "-cmd", `SET extension_directories=['${empty}']`, ":memory:", "-c", "INSTALL spatial"]).then(
    () => "installed",
    (error) => String(error.stderr),
  )
  assert.match(install, /Failed to install local extension "spatial"/)
  // DuckDB creates its v2.0.0/<platform> directories, but no extension file is written.
  assert.deepEqual((await readdir(empty, { recursive: true })).filter((name) => /duckdb_extension/.test(name)), [], "nothing was downloaded")
  // Through the runner, an INSTALL in SQL fails without a request, is not called a gtfs failure (DuckDB's message
  // names the repository path under ~/.gtfs-viz-cli/extensions/gtfs-1.1.0), and says to LOAD instead.
  for (const sql of ["INSTALL spatial", "INSTALL json"]) {
    await assert.rejects(runner.executeRows(dbPath, sql), (error) => {
      assert.match(error.message, /no-extension-repository/, sql)
      assert.doesNotMatch(error.message, /gtfs execution failed|FORCE INSTALL gtfs/, sql)
      assert.match(error.message, /LOAD an installed extension instead/, sql)
      return true
    })
  }
  // gtfs is never installed into DuckDB's extension directory, and the pinned file is unchanged.
  assert.deepEqual((await readdir(platformDirectory)).sort(), ["spatial.duckdb_extension", "spatial.duckdb_extension.info"])
  assert.equal(await sha256(pinnedFile), PINNED_GTFS_BUILDS[engine.platform].sha256)
})
