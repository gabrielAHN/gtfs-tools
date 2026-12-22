// The README, the bundled skill and its command reference document `validate`: the command and its
// sources, the formats, the exit codes, the 8 files the rules cover and what they do not cover.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const read = async (doc) => (await readFile(new URL(doc, import.meta.url), "utf8")).replace(/\s+/g, " ")

test("README, SKILL.md and commands.md document gtfs-tools validate", async () => {
  for (const doc of ["../README.md", "../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md"]) {
    const text = await read(doc)
    assert.ok(text.includes("gtfs-tools validate <feed.zip|directory|https://…|s3://…|r2://…>"), `${doc}: usage`)
    for (const flag of ["--format json", "--format csv", "--date"]) assert.ok(text.includes(flag), `${doc}: ${flag}`)
    assert.match(text, /exits? 0[^.]*1[^.]*2/i, `${doc}: exit codes`)
    assert.match(text, /1\.1\.0 or later/, `${doc}: extension version`)
  }
})

test("README has a Validate a feed section naming the covered files and what is not covered", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8")
  const section = /^## Validate a feed\n([\s\S]*?)(?=^## )/m.exec(readme)?.[1]
  assert.ok(section, "## Validate a feed")
  const text = section.replace(/\s+/g, " ")
  assert.match(text, /MobilityData/)
  for (const file of ["stops", "pathways", "routes", "trips", "stop_times", "shapes", "calendar", "calendar_dates"]) {
    assert.match(text, new RegExp(`\\b${file}\\b`), file)
  }
  for (const file of ["agency", "feed_info", "frequencies", "transfers", "fares", "flex"]) assert.match(text, new RegExp(`\\b${file}\\b`), file)
  assert.match(section, /```bash\n[\s\S]*gtfs-tools validate [\s\S]*```/, "examples")
})

test("the docs say validation runs its statements one at a time, where DuckDB spills, and the memory settings", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8")
  const section = (/^## Validate a feed\n([\s\S]*?)(?=^## )/m.exec(readme)?.[1] ?? "").replace(/\s+/g, " ")
  assert.match(section, /gtfs_validate_sql/)
  assert.match(section, /one at a time/)
  assert.match(section, /Paris/)
  assert.match(section, /private temporary directory[^.]*removed afterwards/)
  for (const doc of ["../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md", "../CHANGELOG.md"]) {
    const text = await read(doc)
    assert.match(text, /one at a time/, `${doc}: statements one at a time`)
    assert.match(text, /private temporary directory/, `${doc}: spill directory`)
  }
  for (const doc of [section, await read("../skills/gtfs-tools/references/commands.md")]) {
    for (const name of ["GTFS_VIZ_DUCKDB_MEMORY_LIMIT", "GTFS_VIZ_DUCKDB_THREADS", "GTFS_VIZ_DUCKDB_TEMP_DIRECTORY"]) assert.ok(doc.includes(name), name)
  }
  // No doc still says validation runs the pragma.
  for (const doc of ["../README.md", "../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md"]) {
    assert.doesNotMatch(await read(doc), /gtfs_validate` pragma/, doc)
  }
})

test("the docs give DuckDB's own default memory limit, not the old cap of half the RAM and 4 GB", async () => {
  // Older CHANGELOG sections keep the history (the cap came in an earlier release); only 1.6.0 is checked.
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8")
  const release = (/^## \[1\.6\.0\][^\n]*\n([\s\S]*?)(?=^## \[)/m.exec(changelog)?.[1] ?? "").replace(/\s+/g, " ")
  const docs = {
    "README.md": await read("../README.md"),
    "SKILL.md": await read("../skills/gtfs-tools/SKILL.md"),
    "commands.md": await read("../skills/gtfs-tools/references/commands.md"),
    "CHANGELOG.md 1.6.0": release,
  }
  assert.ok(release.length > 0, "CHANGELOG.md has a 1.6.0 section")
  const oldDefault = /half the RAM, at most 4 GB|capped at 4 GB|host-aware memory|at the defaults \(4096MB/
  // The changelog names the old cap when it says what changed; it must not give it as the default.
  const oldDefaultInChangelog = /default: half the RAM|at the defaults \(4096MB/
  for (const [name, text] of Object.entries(docs)) {
    assert.doesNotMatch(text, name === "CHANGELOG.md 1.6.0" ? oldDefaultInChangelog : oldDefault, name)
    assert.match(text, /DuckDB's own default memory limit[ ,(]*80% of (?:the )?RAM/, name)
  }
})
