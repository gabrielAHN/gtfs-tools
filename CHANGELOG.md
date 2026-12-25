# Changelog

All notable changes to GTFS Tools (`@gabrielahn/gtfs-tools`) are documented in this file, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Each version lists its changes under Added,
Changed, Removed, Fixed and Security, and its GitHub release notes are that section.

## [Unreleased]

### Added
- `validate <feed> --fixes` lists the edits that clear errors and warnings the feed's own data can answer, from the
  gtfs extension's `gtfs_validation_fixes()`: by rule with the first edit of each, or every edit with
  `--format json` and `--format csv` (file, row, column, the value now and the new one). It changes nothing.
- `validate <feed> --fix <all|code,…> --output <file.zip|directory>` makes them in a new copy of the feed, validates
  the copy and prints each code's notices before and after. The feed itself is never changed and `--output` is never
  overwritten, not even by a file or directory that appears there while the feed validates. If writing the copy fails
  or is stopped (Ctrl-C, SIGTERM or a closed terminal), no part of it is left; if only its validation fails, the copy
  stays and the message says where. Every byte that is not edited stays the same, except a column an edit adds (its name
  in the header and an empty field in every row), the subfolders of a directory (not copied) and the zip entries it
  edits (compressed again, with a new time).
- Both need the gtfs extension 1.2.0 or later. With an older one they exit 2 and say so.

### Fixed
- `validate --format json` failed with "a notice that is not JSON" on a feed with a number too large to read, such as a
  longitude of `1e999`. The report now has the value as the text `Infinity`.
- Closing the terminal during `validate` or the import of a remote feed left its temporary files behind. They are now
  removed, as on Ctrl-C.

## [1.6.1] - 2026-12-22

### Changed
- The README, which is also the npm page, is shorter: what the CLI does, how to install it and a quick
  start. The details it gave (remote feeds, validate's memory settings, zip handling) are in the bundled
  command reference, `skills/gtfs-tools/references/commands.md`, and on the docs site. The CLI itself is
  unchanged.

## [1.6.0] - 2026-12-22

### Added
- `validate <feed.zip|directory|https://…|s3://…|r2://…>` validates a feed with the gtfs DuckDB extension's
  validation, which ports the MobilityData GTFS validator's rules for the 8 files the extension
  imports (stops, pathways, routes, trips, stop_times, shapes, calendar, calendar_dates). It prints a summary
  by rule, or with `--format json` a report shaped like the validator's `report.json` (every notice of each
  code) and with `--format csv` one row per notice. `--date YYYY-MM-DD` sets the date validated for
  (default: today).
- `validate --rules` lists the notice codes `validate` can report (111 with gtfs 1.1.0), each with its
  severity and the official validator's summary, from the extension's `gtfs_validation_rules()`. With
  `--format json` it adds each notice's fields and their types, and with `--format csv` the field names.
- `validate` exits 0 without ERROR notices, 1 with at least one and 2 when validation could not run. It
  needs the gtfs extension 1.1.0 or later and says how to update an older one; it never updates it itself.
- `validate` gets the validation's statements from the extension's `gtfs_validate_sql` and runs them one at
  a time in a DuckDB session, each committed on its own, so DuckDB frees a working table as soon as a
  statement replaces or empties it: memory stays bounded. Paris (an 809 MB `stop_times.txt`) validated in
  17 s with a 4.3 GiB peak on a 16 GiB Apple M4 with a 4096MB memory limit and 2 threads; a machine with less
  RAM gets a lower default limit and spills more. DuckDB spills into a private temporary directory in the
  system's `TMPDIR` that is removed afterwards, also on Ctrl-C or SIGTERM, unless
  `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` names another. A relative `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` resolves
  against the current directory, and DuckDB's spill files can stay there after a failed run. An
  out-of-memory or temp-space error, or a DuckDB the system stops with SIGKILL (as when memory runs out),
  names the memory limit and threads in use and how to change them (`GTFS_VIZ_DUCKDB_MEMORY_LIMIT`,
  `GTFS_VIZ_DUCKDB_THREADS`, `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY`). A DuckDB that crashes with another signal
  keeps its own error message, followed by the signal's name.
- Remote feeds download and authenticate as for `import`. A zip is read from a private temporary directory
  that is removed afterwards, also on Ctrl-C or SIGTERM. Validation never changes the imported dataset or
  the dashboard.
- Zips are read as the official validator reads them: only files at the root, names compared without case
  (the first of two such entries is read). Files in a folder of the zip are listed on stderr and not read,
  and a GTFS file in a folder is reported as the validator's `invalid_input_files_in_subfolder` ERROR. A zip
  with two entries of the same name is refused. With Node.js 18.15 or later, extraction stops before it
  would leave less than 512 MiB free on the disk. A directory whose path has a control character is
  refused; one whose path has `*`, `?` or `[`, which DuckDB reads as a file pattern, is validated through
  links in a temporary directory.
- The agent skill has a **Debug a notice** table: for the common kinds of `validate` notice, the fields to
  read and the command that shows the data it is about (a service's calendar, a trip's stop times, its shape,
  a route, a stop, a pathway), and how to find the row a row notice names.

### Changed
- The CLI loads the gtfs extension 1.1.0 by default, which the DuckDB community repository does not serve yet: on
  first use it downloads the build for the DuckDB platform from the gtfs-duckdb v1.1.0 GitHub release (six DuckDB
  v2.0.0 platforms) to `~/.gtfs-viz-cli/extensions/`, checks the download and the extension inside it against the
  SHA-256s the CLI pins, and loads the file by path with `duckdb -unsigned`. DuckDB loads only extensions it
  signed (its core and community builds), so this build is unsigned; the pinned SHA-256 is what stands for its
  signature, and the cached file is checked again, once per CLI process, before it is loaded. A download that does
  not match is neither saved nor loaded. The CLI never installs it into DuckDB's extension directory, so a gtfs
  installed from the community repository stays as it is. `GTFS_EXTENSION_REPOSITORY=community` installs the
  signed community build as before (gtfs 1.0.2, without validation, until the community repository serves 1.1.0),
  and an `https://…` URL another repository. A dataset imported with 1.5.x keeps the community repository it was
  imported with. A later release switches the default back to the community repository once it serves gtfs 1.1.0.
- The bundled dashboard is built from the GTFS Viz release that adds validation (commit `6ded6b5`). Its
  header's file button names the imported feed. Validation in the browser (the Validation page, and the
  report of an import that fails) belongs to the GTFS Viz web app: the dashboard has no Validation item,
  its Validation page says to run `gtfs-tools validate`, and `validate` validates a feed from the command
  line.
- DuckDB sessions (`import`, the dashboard and `validate`) use DuckDB's own default memory limit (80% of the
  RAM it detects, container limits included) instead of half the RAM capped at 4 GB.
  `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` still sets a limit, and the out-of-memory and SIGKILL messages name the
  limit in force. On a machine shared with other heavy processes, set a lower limit so that DuckDB spills
  sooner.

### Fixed
- `import` reads a local zip whose name has `*`, `?` or `[` itself. `unzip` read such a name as a pattern of
  zip names, so `feed[1].zip` read `feed1.zip`, and `feed*.zip` read every zip it matched, one after the
  other. A GTFS file whose path in the zip has `*`, `?`, `[` or `\`, or starts with `-`, such as
  `[a]/stops.txt`, is read as that entry alone too: `unzip` read the path as a pattern or as an option.
- `query --sql` with several statements that return rows, such as `PRAGMA gtfs_validate(...)` then a `SELECT`,
  prints the rows of the last statement that returns rows instead of failing to parse DuckDB's output.
- An SQL error that names a gtfs table or function, such as a missing `gtfs_validation_notices`, no longer
  ends with the advice to install the gtfs extension; only an error installing or loading it does.

### Security
- With the default gtfs build, every DuckDB process the CLI starts that loads gtfs (`import`, `validate`, `query`
  and the dashboard's queries) runs with `-unsigned`, which turns off DuckDB's signature check for every extension
  that process loads, spatial included. So before the first such process the CLI loads spatial in a DuckDB process
  that checks its signature, installing it once if it is missing (also for `validate`, which never uses it), and a
  spatial that fails the check stops the command. The `-unsigned` processes run with
  `autoinstall_known_extensions` off and with no repository for an `INSTALL` without `FROM`, so they download no
  extension on their own, and an `INSTALL` there fails with a hint to `LOAD` the extension instead. SQL that names
  a repository (`INSTALL … FROM`, `UPDATE EXTENSIONS`) in `query` would still download one without a signature
  check. A process could still load an unsigned file it is asked to load by path; the dashboard's SQL endpoint,
  which can already write files with `COPY`, still needs the session's random id.
  `GTFS_EXTENSION_REPOSITORY=community` runs DuckDB without `-unsigned`.

## [1.5.5] - 2026-11-05

### Changed
- The bundled dashboard's manifest no longer needs a `version`; it is exactly `{name, commit, cliApi}`.
  `scripts/build-dashboard.mjs` and its restore of an interrupted update accept that shape and the older
  one with a semver `version`, so an installed older dashboard can still be restored or replaced.
  Messages name a dashboard by its short commit.
- A release packs and publishes one package, and the version-bump check watches only `package.json`.

### Removed
- The switch that made messages name a `gtfs-viz` command. Help, usage, hints,
  errors and `--version` always say `gtfs-tools`, and `update` always installs `@gabrielahn/gtfs-tools`.
  The data directory `~/.gtfs-viz-cli`, the `GTFS_VIZ_*` variables and the dashboard's CLI API v1
  (`/__gtfs_viz/api/*`) keep their names, so an existing dataset keeps working.
- `Bash(gtfs-viz:*)` from the agent skill's Claude Code `allowed-tools`; the skill names only `gtfs-tools`.

## [1.5.4] - 2026-11-05

### Added
- `import` also takes an `http(s)://` URL or an `s3://`, `s3a://`, `s3n://` or `r2://` object. The feed is
  downloaded and checked before the current dataset changes, and the download is deleted afterwards, also
  on Ctrl-C or SIGTERM.
- Bucket access goes through DuckDB secrets: a matching secret (including persistent ones), then AWS
  environment variables, profile or SSO through `credential_chain`, then an anonymous request.
  S3-compatible stores such as MinIO use a secret's `ENDPOINT`; `r2://` needs an R2 secret.

### Changed
- The command is `gtfs-tools` (it was `gtfs-viz`), and the agent skill is `gtfs-tools`
  (`npx skills add gabrielAHN/gtfs-tools`); an old `gtfs-viz` skill directory is left in place and
  reported as stale. The dataset (`~/.gtfs-viz-cli`), the dashboard daemon and the `DUCKDB_BIN`,
  `GTFS_EXTENSION_REPOSITORY` and `GTFS_VIZ_*` variables are unchanged.
- The CLI loads the GTFS DuckDB `gtfs` extension instead of bundling its own SQL toolbox, and imports
  feeds with the extension's `gtfs_import` pragma. It carries its own copy of the extension client, the
  import SQL and the named queries, and no longer depends on any `@gtfs-viz` package.
- The `gtfs` extension installs from the DuckDB community repository unless `GTFS_EXTENSION_REPOSITORY`
  names another repository. Community builds need a DuckDB v2.0.0 CLI.
- DuckDB runs without `AI_AGENT`, so DuckDB 2.0's agent mode never changes its output.
- The bundled dashboard is built from GTFS Viz, a git submodule at `gtfs-viz/`:
  `scripts/build-dashboard.mjs` (`npm run dashboard`) runs its `yarn build:dashboard` and installs the
  result into `dashboard/`. The CLI refuses a dashboard whose manifest does not declare `cliApi: 1`.
  `GTFS_VIZ_DASHBOARD_DIST` still serves another build.
- The README links to the docs site.
- A release first checks, builds and packs in a job with read-only contents and no npm token; a second job
  tags `v<version>`, creates the GitHub release and publishes the packed tarball without installing
  anything. CI runs the DuckDB integration tests on the DuckDB v2.0.0 CLI with the community `gtfs`
  extension and fails on any skipped test.

### Fixed
- A dashboard daemon that an older version left running is replaced the first time the dashboard opens,
  so the dashboard no longer fails with HTTP 500 after an upgrade. `daemon.json` records the daemon's
  `cliVersion` and `packageRoot`, and a daemon is reused only when it runs the same version from an
  install that still holds that version and its dashboard.
- `stop`, a re-import and a daemon replacement signal the recorded daemon pid (SIGTERM, then SIGKILL)
  only after checking its command line and port, so a reused pid is never killed.

### Security
- URLs with a user name or password are refused. An `@` in an http(s) path must be written as `%40`,
  so a URL can't hide credentials in its path.
- Saved datasets, status output and errors show a source only as parsed, without its query string or
  credentials. A refused source is shown as `<scheme>://…`.
- `import` and `status` print text from outside the CLI, such as a server's reason phrase or a stored
  source, without escape sequences, control or bidi characters.
- `scripts/build-dashboard.mjs` fails closed: a build with links, hard links or devices, without
  `index.html`, or whose manifest is not a `cliApi: 1` `gtfs-viz-dashboard` one leaves the existing
  dashboard untouched.
- `scripts/build-dashboard.mjs --out` only ever replaces a dashboard: a missing or empty directory, or one
  holding a `gtfs-viz-dashboard` manifest. Any other directory, a symbolic link, and the current
  directory, the package root, `$HOME`, `/` or a parent of them are refused untouched.
- Names that the file system would store as one file (case or Unicode NFC/NFD variants) are refused with
  a clear error, and a dashboard left in `.dashboard.old-*` by an interrupted update is restored on the
  next run.
- The release workflow sets the npm token only in its publish step, and checkouts that run `npm ci` keep
  no git credentials.

## [1.5.3] - 2026-09-16

### Added
- `route-bands` builds route bands on demand with the DuckDB corridor macros, so routes that share a
  corridor render as stable parallel bands in the dashboard.
- The bundled skill documents the route-bands workflow.

### Changed
- Installing with `GTFS_VIZ_RESET_DATA=1` resets imported feeds and sessions; other installs and updates
  keep them.
- Needs Node 22 and the DuckDB CLI with the `spatial` extension.

### Fixed
- Spatial SQL runs in one DuckDB process, and extension installation is retried only for a confirmed
  missing `spatial` extension.
- The dashboard's HTTP bridge reports real DuckDB errors instead of a missing executable.
- Route-band rows and their macro-version metadata rebuild in one transaction; a failed or out-of-memory
  rebuild keeps the last valid result.

## [1.5.2] - 2026-08-24

### Added
- `reroute --trip <id>` opens a trip directly in its reroute form.

### Fixed
- Applying a reroute returns to the edited trip, so the replacement stops show immediately.
- Reroute commands and skill links open the right form, edited trip or Edits & Export comparison view.

## [1.5.1] - 2026-08-24

### Added
- Trip, stop-time, calendar and calendar-date editing, with batch `apply` of a changeset.
- `reroute`, `remove_stops`, `truncate_trip`, `split_trip` and `run_local` operations.
- Edit-aware `edits`, `calendar`, trip review and GTFS export, and direct Edits & Export verification
  links with table/map comparison and pagination flags.
- Provider-aware `install-skill` for OpenAI/Codex, Anthropic/Claude Code, Google/Gemini CLI and generic
  Agent Skills.
- `version`, `--version` and `-v`; `update` with `--check`, `--force` and an optional skill refresh; `h`
  as an alias of `help` and `-h`.
- Skill: an alert-to-GTFS editing workflow with changeset schemas and CLI verification steps, real
  service-date and time-range checks (including GTFS times past 24:00), and reroute guidance.

### Changed
- DuckDB sessions use fewer threads, a memory budget of 50% of RAM capped at 4 GB, no insertion-order
  preservation and a persistent spill directory; each default has an environment override.
- Updates keep imported GTFS data and session state, report the current and latest versions, and never
  downgrade a newer local build.
- Stop lookup falls back to the complete stop set for stations, platforms and raw stop IDs.

## [1.5.0] - 2026-07-22

### Added
- `trips` and `trip` commands with `--route`, `--service`, `--compare` and `--view`.
- `calendar` with a `--route` filter and service detail lookup.
- `shapes` with a `--route` filter and shape point listing.
- Skill: commands, trip editing and compare examples.

### Changed
- `import` starts a dashboard session.
- `stations --pathways "yes"` and `--wheelchair "accessible"` accept text labels.
- `routes --type Subway` matches by substring (for example "Subway, Metro").

### Fixed
- `stop-info` falls back to the stations table and raw stops for station names and platform IDs, and
  `stops --id` and `stop-info --id` fall back to raw stops for platform IDs.
- `station_shortest_route` falls back to any timed route when no entrance-to-entrance route exists.

## [1.4.0] - 2026-06-15

### Added
- `routes` and `route` commands with `--service`, `--trip` and `--compare`, and positional views such as
  `route "Red Line" service --data`.
- Context-aware help, for example `routes service -h`.
- `--url-only` prints the dashboard link without opening a browser.
- Skill: route, service and compare commands.

### Changed
- A command opens the dashboard by default; `--data` prints to the terminal. Data is checked before the
  dashboard opens.

## [1.3.2] - 2026-05-04

### Changed
- The README and the skill say the extension SQL is embedded in the CLI; no separate install is needed.

### Fixed
- DuckDB errors printed on stderr are reported as errors instead of being ignored.

## [1.3.1] - 2026-05-01

### Changed
- The CLI builds its import SQL from the GTFS DuckDB extension package it shares with the web app (load
  macros, then views, tables and indexes after the CSV import) instead of the whole procedures SQL file.
- `install-skill` tailors the installed skill to the agent (Claude Code gets `allowed-tools`).
- The skill's supporting files move to `references/`.

### Security
- The dashboard's HTTP server stops sending `access-control-allow-origin: *` on its data and SQL
  endpoints (two `navigate` replies still sent it until a later release).
- Its `sql` and `navigate` endpoints require the session ID.
- Request bodies are capped at 1 MB.
- `add_node` checks that `--lat` and `--lon` are numbers before they reach SQL.

## [1.3.0] - 2026-05-01

### Added
- A self-contained CLI (esbuild bundle, no runtime npm dependencies) that imports a GTFS zip into a local
  DuckDB database and opens a browser dashboard.
- Station and stop browsing with filters, for example `stations --name "Park" --pathways "yes"
  --wheelchair "accessible"`.
- Pathway and stop editing: `add_connection`, `update_connection`, `delete_connection`, `add_node`,
  `update_node` and `delete_node`.
- `export` merges edits with the original data and writes GTFS CSV files.
- `examples` shows usage examples; `clean` stops the daemon and removes all local data; `--help` shows
  grouped commands with their flags.
- Any dashboard command starts the session automatically.
- Agent skills in the agentskills.io format, installed with `install-skill`.

### Changed
- Imported datasets expire after 7 days; the dashboard server exits after 30 minutes without activity.
- Importing a new feed stops a running dashboard session.

[1.6.1]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.6.1
[1.6.0]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.6.0
[1.5.5]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.5
[1.5.4]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.4
[1.5.3]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.3
[1.5.2]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.2
[1.5.1]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.1
[1.5.0]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.5.0
[1.4.0]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.4.0
[1.3.2]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.3.2
[1.3.1]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.3.1
[1.3.0]: https://github.com/gabrielAHN/gtfs-tools/releases/tag/v1.3.0
