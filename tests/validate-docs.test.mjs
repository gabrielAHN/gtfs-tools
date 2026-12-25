// The README, the bundled skill and its command reference document `validate`: the command and its
// sources, the formats, the exit codes, the 8 files the rules cover and what they do not cover.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const read = async (doc) => (await readFile(new URL(doc, import.meta.url), "utf8")).replace(/\s+/g, " ")

// The README lists the main features only; the skill and its command reference give the details.
test("SKILL.md and commands.md document gtfs-tools validate", async () => {
  for (const doc of ["../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md"]) {
    const text = await read(doc)
    assert.ok(text.includes("gtfs-tools validate <feed.zip|directory|https://…|s3://…|r2://…>"), `${doc}: usage`)
    for (const flag of ["--format json", "--format csv", "--date"]) assert.ok(text.includes(flag), `${doc}: ${flag}`)
    assert.match(text, /exits? 0[^.]*1[^.]*2/i, `${doc}: exit codes`)
    assert.match(text, /1\.1\.0 or later/, `${doc}: extension version`)
  }
})

test("the README names validate and its rules; SKILL.md names the covered files and what is not covered", async () => {
  const readme = await read("../README.md")
  assert.match(readme, /\*\*Validate\*\*[^\n]{0,200}MobilityData GTFS validator[^\n]{0,200}summary, JSON or CSV/)
  assert.match(readme, /```bash [^`]*gtfs-tools validate [^`]*```/, "example")
  const text = await read("../skills/gtfs-tools/SKILL.md")
  for (const file of ["stops", "pathways", "routes", "trips", "stop_times", "shapes", "calendar", "calendar_dates"]) {
    assert.match(text, new RegExp(`\\b${file}\\b`), file)
  }
  for (const file of ["agency", "feed_info", "frequencies", "transfers", "fares", "flex"]) assert.match(text, new RegExp(`\\b${file}\\b`), file)
})

test("SKILL.md and commands.md document --fixes and --fix, the copy they write and the extension they need", async () => {
  for (const doc of ["../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md"]) {
    const text = await read(doc)
    for (const usage of ["--fixes", "--fix all --output", "--fix invalid_date,duplicate_key --output"]) assert.ok(text.includes(usage), `${doc}: ${usage}`)
    assert.match(text, /changes nothing/, doc)
    assert.match(text, /new copy/, doc)
    assert.match(text, /1\.2\.0 or later/, doc)
  }
  assert.match(await read("../README.md"), /gtfs-tools validate \.\/feed\.zip --fixes/)
})

test("the docs say validation runs its statements one at a time, where DuckDB spills, and the memory settings", async () => {
  const section = await read("../skills/gtfs-tools/references/commands.md")
  assert.match(section, /gtfs_validate_sql/)
  assert.match(section, /one at a time/)
  assert.match(section, /Paris/)
  assert.match(section, /private temporary directory[^.]*removed afterwards/)
  for (const doc of ["../skills/gtfs-tools/SKILL.md", "../skills/gtfs-tools/references/commands.md", "../CHANGELOG.md"]) {
    const text = await read(doc)
    assert.match(text, /one at a time/, `${doc}: statements one at a time`)
    assert.match(text, /private temporary directory/, `${doc}: spill directory`)
  }
  for (const name of ["GTFS_VIZ_DUCKDB_MEMORY_LIMIT", "GTFS_VIZ_DUCKDB_THREADS", "GTFS_VIZ_DUCKDB_TEMP_DIRECTORY"]) assert.ok(section.includes(name), name)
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
    // The README leaves memory settings to the docs; it only must not give the old default.
    if (name !== "README.md") assert.match(text, /DuckDB's own default memory limit[ ,(]*80% of (?:the )?RAM/, name)
  }
})
