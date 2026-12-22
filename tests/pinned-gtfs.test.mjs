// The gtfs 1.1.0 build gtfs-tools pins (src/duckdb/pinned-gtfs.ts): the table of release assets and SHA-256s, the
// download that is checked before it is saved, the cached file that is checked before it is loaded, and the DuckDB
// arguments that load it by path. Network-free: downloads go to an injected fetch and pins.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { gzipSync } from "node:zlib"
import { build } from "esbuild"

let loads = 0
// A fresh copy of the module each time, so the in-process cache of checked files starts empty.
const loadPinned = async () => {
  const result = await build({
    entryPoints: [new URL("../src/duckdb/pinned-gtfs.ts", import.meta.url).pathname],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  })
  const source = `${Buffer.from(result.outputFiles[0].contents).toString("utf8")}\n// load ${++loads}\n`
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex")
const ENGINE = { version: "v2.0.0", platform: "osx_arm64" }

// Pins for a stand-in extension, and a fetch that serves `body` (or answers `status`) and counts its calls.
const fixture = async (t, { body, status = 200, throws } = {}) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "gtfs-tools-pinned-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const extension = Buffer.from("stand-in gtfs extension bytes\n")
  const compressed = gzipSync(extension)
  const builds = { osx_arm64: { asset: "gtfs-v2.0.0-osx_arm64.duckdb_extension.gz", gzSha256: sha256(compressed), sha256: sha256(extension) } }
  const urls = []
  const fetch = async (url) => {
    urls.push(url)
    if (throws) throw typeof throws === "function" ? throws() : new Error(throws)
    const data = body ?? compressed
    return { ok: status >= 200 && status < 300, status, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) }
  }
  return { home, extension, compressed, builds, urls, options: { home, fetch, builds, release: "https://example.test/releases/download/v1.1.0" } }
}

test("the pinned table names the gtfs-duckdb v1.1.0 release asset and two SHA-256s for each DuckDB v2.0.0 platform", async () => {
  const pinned = await loadPinned()
  assert.equal(pinned.PINNED_GTFS_SOURCE, "release")
  assert.equal(pinned.PINNED_GTFS_VERSION, "1.1.0")
  assert.equal(pinned.PINNED_GTFS_DUCKDB, "v2.0.0")
  assert.equal(pinned.PINNED_GTFS_RELEASE, "https://github.com/gabrielAHN/gtfs-duckdb/releases/download/v1.1.0")
  assert.deepEqual(Object.keys(pinned.PINNED_GTFS_BUILDS).sort(), [
    "linux_amd64",
    "linux_arm64",
    "osx_amd64",
    "osx_arm64",
    "windows_amd64",
    "windows_amd64_mingw",
  ])
  for (const [platform, entry] of Object.entries(pinned.PINNED_GTFS_BUILDS)) {
    assert.equal(entry.asset, `gtfs-v2.0.0-${platform}.duckdb_extension.gz`)
    assert.match(entry.gzSha256, /^[0-9a-f]{64}$/, platform)
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, platform)
    assert.notEqual(entry.gzSha256, entry.sha256, platform)
  }
  assert.ok(Object.isFrozen(pinned.PINNED_GTFS_BUILDS))
})

test("a checked download is saved under ~/.gtfs-viz-cli and reused without downloading again", async (t) => {
  const { home, extension, urls, options } = await fixture(t)
  const pinned = await loadPinned()
  const file = await pinned.ensurePinnedGtfs(ENGINE, options)
  assert.equal(file, path.join(home, ".gtfs-viz-cli", "extensions", "gtfs-1.1.0", "v2.0.0", "osx_arm64", "gtfs.duckdb_extension"))
  assert.deepEqual(await readFile(file), extension)
  assert.deepEqual(urls, ["https://example.test/releases/download/v1.1.0/gtfs-v2.0.0-osx_arm64.duckdb_extension.gz"])
  assert.deepEqual(await readdir(path.dirname(file)), ["gtfs.duckdb_extension"], "no temporary file is left")

  assert.equal(await pinned.ensurePinnedGtfs(ENGINE, options), file)
  const again = await loadPinned()
  assert.equal(await again.ensurePinnedGtfs(ENGINE, options), file, "another process reuses the checked file")
  assert.equal(urls.length, 1)
})

test("a cached file that no longer matches is downloaded again before it is loaded", async (t) => {
  const { extension, urls, options } = await fixture(t)
  const file = await (await loadPinned()).ensurePinnedGtfs(ENGINE, options)
  await writeFile(file, "tampered")
  assert.equal(await (await loadPinned()).ensurePinnedGtfs(ENGINE, options), file)
  assert.deepEqual(await readFile(file), extension)
  assert.equal(urls.length, 2)
})

test("a download that does not match the pins is neither saved nor loaded", async (t) => {
  const cases = [
    { name: "gz", body: gzipSync(Buffer.from("other bytes")) },
    { name: "not gzip", body: Buffer.from("not gzip at all") },
  ]
  for (const { name, body } of cases) {
    const { home, options } = await fixture(t, { body })
    await assert.rejects((await loadPinned()).ensurePinnedGtfs(ENGINE, options), (error) => {
      assert.match(error.message, /does not match the SHA-256 gtfs-tools pins for osx_arm64, so it was not saved or loaded/, name)
      assert.match(error.message, /GTFS_EXTENSION_REPOSITORY=community/, name)
      return true
    })
    assert.deepEqual(await readdir(home), [], `${name}: nothing is written`)
  }
  // The .gz matches but the extension inside does not.
  const { builds, options } = await fixture(t)
  const wrong = { ...options, builds: { osx_arm64: { ...builds.osx_arm64, sha256: "0".repeat(64) } } }
  await assert.rejects((await loadPinned()).ensurePinnedGtfs(ENGINE, wrong), /does not match the SHA-256/)
})

test("a failed download names the URL and the community opt-out", async (t) => {
  const notFound = await fixture(t, { status: 404 })
  await assert.rejects((await loadPinned()).ensurePinnedGtfs(ENGINE, notFound.options), (error) => {
    assert.match(error.message, /^Downloading gtfs 1\.1\.0 from https:\/\/example\.test\/releases\/download\/v1\.1\.0\/gtfs-v2\.0\.0-osx_arm64\.duckdb_extension\.gz failed: HTTP 404\./)
    assert.match(error.message, /GTFS_EXTENSION_REPOSITORY=community/)
    return true
  })
  // As Node's fetch rejects offline: "fetch failed", the reason in its cause.
  const offline = await fixture(t, {
    throws: () => new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), { code: "ENOTFOUND" }) }),
  })
  await assert.rejects(
    (await loadPinned()).ensurePinnedGtfs(ENGINE, offline.options),
    /failed: fetch failed \(ENOTFOUND: getaddrinfo ENOTFOUND github\.com\)\. Set GTFS_EXTENSION_REPOSITORY=community/,
  )
  const plain = await fixture(t, { throws: "getaddrinfo ENOTFOUND github.com" })
  await assert.rejects((await loadPinned()).ensurePinnedGtfs(ENGINE, plain.options), /failed: getaddrinfo ENOTFOUND github\.com\. Set GTFS_EXTENSION_REPOSITORY=community/)
})

test("another DuckDB version or an unpinned platform fails before any download", async (t) => {
  const { urls, options } = await fixture(t)
  const pinned = await loadPinned()
  await assert.rejects(pinned.ensurePinnedGtfs({ version: "v1.4.3", platform: "osx_arm64" }, options), /Install the DuckDB v2\.0\.0 CLI or set DUCKDB_BIN/)
  for (const platform of ["windows_arm64", "__proto__", "toString"]) {
    await assert.rejects(pinned.ensurePinnedGtfs({ version: "v2.0.0", platform }, options), new RegExp(`no gtfs 1\\.1\\.0 build for the DuckDB platform ${platform} \\(it has osx_arm64\\)`))
  }
  assert.deepEqual(urls, [])
})

test("the DuckDB arguments load the checked file by path with -unsigned, never install and never download", async () => {
  const pinned = await loadPinned()
  const args = pinned.pinnedGtfsStartupArgs("/home/me/.gtfs-viz-cli/extensions/gtfs-1.1.0/v2.0.0/osx_arm64/gtfs.duckdb_extension")
  assert.deepEqual(args, [
    "-unsigned",
    "-cmd",
    "SET autoinstall_known_extensions = false",
    "-cmd",
    `SET custom_extension_repository = '${path.join("/home/me/.gtfs-viz-cli/extensions/gtfs-1.1.0/v2.0.0/osx_arm64", "no-extension-repository")}'`,
    "-cmd",
    "LOAD '/home/me/.gtfs-viz-cli/extensions/gtfs-1.1.0/v2.0.0/osx_arm64/gtfs.duckdb_extension'",
  ])
  // -unsigned turns off DuckDB's signature check for the whole process: before anything loads, autoinstall is off
  // and an INSTALL without FROM points at a directory that does not exist.
  const load = args.findIndex((arg) => arg.startsWith("LOAD"))
  assert.ok(args.indexOf("SET autoinstall_known_extensions = false") < load)
  assert.ok(args.findIndex((arg) => arg.startsWith("SET custom_extension_repository")) < load)
  assert.doesNotMatch(args.join("\n"), /INSTALL /)
  assert.deepEqual(pinned.pinnedGtfsStartupArgs("/Users/o'neil/gtfs.duckdb_extension").slice(-2), ["-cmd", "LOAD '/Users/o''neil/gtfs.duckdb_extension'"])
  // The default home is the user's.
  assert.equal(pinned.pinnedGtfsPath(ENGINE), path.join(os.homedir(), ".gtfs-viz-cli", "extensions", "gtfs-1.1.0", "v2.0.0", "osx_arm64", "gtfs.duckdb_extension"))
})

// DuckDB 2.0.0's messages (measured with the stock CLI) for a spatial that is not installed and one whose signature
// does not match.
const NOT_INSTALLED = `IO Error: Extension "/home/me/.duckdb/extensions/v2.0.0/osx_arm64/spatial.duckdb_extension" not found.
Extension "spatial" is an existing extension.

Install it first using "INSTALL spatial".`
const BAD_SIGNATURE = `IO Error: Extension "/home/me/.duckdb/extensions/v2.0.0/osx_arm64/spatial.duckdb_extension" could not be loaded because its signature is either missing or invalid and unsigned extensions are disabled by configuration.
Start the shell with the -unsigned parameter to allow this (e.g. duckdb -unsigned).
hint: -agent renders errors as JSON and results compactly for AI coding agents (duckdb -help lists all options)`

// A stand-in for "run this SQL in a DuckDB process without -unsigned": fails each SQL with the listed messages, in turn.
const signedRunner = (failures = {}) => {
  const calls = []
  return {
    calls,
    run: async (sql) => {
      calls.push(sql)
      const message = failures[sql]?.shift()
      if (message) throw new Error(message)
    },
  }
}

test("spatial is loaded with its signature checked, and installed only when it is missing", async () => {
  const pinned = await loadPinned()
  const installed = signedRunner()
  await pinned.checkPinnedGtfsDependencies(installed.run)
  assert.deepEqual(installed.calls, ["LOAD spatial;"], "an installed spatial, from any repository, is only loaded")

  const missing = signedRunner({ "LOAD spatial;": [NOT_INSTALLED] })
  await pinned.checkPinnedGtfsDependencies(missing.run)
  assert.deepEqual(missing.calls, ["LOAD spatial;", "INSTALL spatial; LOAD spatial;"])
})

test("a spatial that fails DuckDB's signature check stops the command and is not reinstalled", async () => {
  const pinned = await loadPinned()
  const tampered = signedRunner({ "LOAD spatial;": [BAD_SIGNATURE] })
  await assert.rejects(pinned.checkPinnedGtfsDependencies(tampered.run), (error) => {
    assert.match(error.message, /signature is either missing or invalid/)
    assert.match(error.message, /Nothing was loaded unchecked/)
    assert.match(error.message, /FORCE INSTALL spatial" \(never load it with -unsigned\)/)
    // DuckDB's own advice to start the shell with -unsigned is dropped.
    assert.doesNotMatch(error.message, /-unsigned parameter|duckdb -unsigned\)/)
    return true
  })
  assert.deepEqual(tampered.calls, ["LOAD spatial;"])

  // The download of a missing spatial fails (offline, or a file a signed INSTALL refuses).
  const offline = signedRunner({ "LOAD spatial;": [NOT_INSTALLED], "INSTALL spatial; LOAD spatial;": ["IO Error: Failed to download extension \"spatial\""] })
  await assert.rejects(pinned.checkPinnedGtfsDependencies(offline.run), /Failed to download extension "spatial"[\s\S]*check the network/)
  assert.deepEqual(offline.calls, ["LOAD spatial;", "INSTALL spatial; LOAD spatial;"])
})
