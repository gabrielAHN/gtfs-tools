# GTFS Tools

[![npm @gabrielahn/gtfs-tools](https://img.shields.io/npm/v/@gabrielahn/gtfs-tools?label=%40gabrielahn%2Fgtfs-tools)](https://www.npmjs.com/package/@gabrielahn/gtfs-tools)
[![Release](https://img.shields.io/github/v/release/gabrielAHN/gtfs-tools)](https://github.com/gabrielAHN/gtfs-tools/releases)

A command-line tool for GTFS transit feeds. Import a feed, validate it with the MobilityData GTFS
validator's rules, browse and edit stations, stops, routes, trips and pathways, compare schedules, and
export GTFS CSV. It runs on a local DuckDB database with
the `gtfs` [DuckDB community extension](https://duckdb.org/community_extensions/extensions/gtfs), and
opens the [GTFS Viz](https://github.com/gabrielAHN/gtfs-viz) dashboard in your browser.

**[Docs](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-tools/cli/)** ·
**[Web app](https://gtfs-viz-production-f1a4.up.railway.app)** ·
**[Agent skill](https://gtfs-viz-production-f1a4.up.railway.app/docs/agents/)** ·
**[Changelog](CHANGELOG.md)**

## Install

```bash
npm install -g @gabrielahn/gtfs-tools      # command: gtfs-tools
```

You need Node.js 18+ and the [DuckDB CLI](https://duckdb.org/docs/installation) **v2.0.0**, either on
`PATH` or set as `DUCKDB_BIN`. On first use the CLI downloads the gtfs 1.1.0 build for your platform from the
[gtfs-duckdb v1.1.0 release](https://github.com/gabrielAHN/gtfs-duckdb/releases/tag/v1.1.0) to
`~/.gtfs-viz-cli/extensions/`, checks it against the SHA-256 the CLI pins, and loads it with
`duckdb -unsigned`, because DuckDB loads only extensions it signed (its core and community builds). As
`-unsigned` also skips the signature check of every other extension, every command (`validate` included)
first loads spatial in a DuckDB process that checks it, installing it once if it is missing. The
`-unsigned` processes download no extension on their own (no autoinstall, and `INSTALL` without `FROM` has
no repository), so SQL you run with `query` should `LOAD` extensions, not `INSTALL` them; an
`INSTALL … FROM <repository>` or `UPDATE EXTENSIONS` there would download without a signature check. It does
this until the community repository serves gtfs 1.1.0. Set
`GTFS_EXTENSION_REPOSITORY=community` to install the signed community build instead
(`INSTALL gtfs FROM community`), or to an `https://…` repository to use another one.

## Quick start

```bash
gtfs-tools import ./feed.zip                       # a local zip
gtfs-tools import https://example.com/gtfs/feed.zip  # a URL
gtfs-tools import s3://my-bucket/gtfs/feed.zip     # a bucket (also s3a://, s3n://, r2://)
gtfs-tools validate ./feed.zip                     # check it against the GTFS validator's rules
gtfs-tools stations --name "Park"                  # browse with filters
gtfs-tools station "Park Street"                   # open it in the dashboard
gtfs-tools station "Park Street" --data            # or print it in the terminal
gtfs-tools examples                                # every command, with examples
```

- **Output:** with no flag, a command opens the dashboard. `--data` prints a table, `--format json`
  prints JSON, and `--url-only` prints the dashboard link.
- **Help:** `gtfs-tools h <command>` shows the full help for one command. The
  [CLI docs](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-tools/cli/) list them all.

## Remote feeds

Remote feeds are downloaded first and must be zip files. Download and validation failures (not a zip,
no `stops.txt`) leave the current dataset untouched; a failure during the DuckDB import itself still
clears it, as for local files.

- **Stored source:** the dataset keeps the source without its query string or credentials. A
  pre-signed URL works, and its signature is never stored.
- **Bucket access:** `s3://` and `r2://` use [DuckDB secrets](https://duckdb.org/docs/stable/configuration/secrets_manager).
  - **s3:** the CLI tries a matching secret first, then AWS credentials (env, profile or SSO), then
    anonymous access.
  - **r2 and MinIO:** these need a secret:
    ```bash
    duckdb -c "CREATE PERSISTENT SECRET (TYPE r2, KEY_ID '…', SECRET '…', ACCOUNT_ID '…')"
    ```

Never put credentials in a URL. URLs with a user name or password are refused, and so is an unencoded
`@` in an http(s) path: write it as `%40`.

## Validate a feed

`gtfs-tools validate <feed.zip|directory|https://…|s3://…|r2://…>` checks a feed with the gtfs DuckDB
extension's validation and prints a summary by rule:

```bash
gtfs-tools validate ./feed.zip                                   # summary table
gtfs-tools validate ./feed/ --date 2026-06-01                     # a directory of .txt files
gtfs-tools validate https://example.com/gtfs/feed.zip --format json > report.json
gtfs-tools validate s3://my-bucket/gtfs/feed.zip --format csv > notices.csv
gtfs-tools validate --rules                                       # the notice codes it can report
```

- **Rules:** a port of the [MobilityData GTFS validator](https://github.com/MobilityData/gtfs-validator)'s
  rules for the 8 files the extension imports: stops, pathways, routes, trips, stop_times, shapes, calendar
  and calendar_dates. Other files (agency, feed_info, frequencies, transfers, fares, flex, …) are not
  validated.
- **Output:** `--format json` is shaped like the validator's `report.json`, with every notice of each code;
  `--format csv` has one row per notice. `--date` sets the date the feed is validated for (default: today).
- **Rules list:** `validate --rules` lists the notice codes it can report (111 with gtfs 1.1.0), with their
  severity and the official validator's summary, from the extension's `gtfs_validation_rules()`;
  `--format json` or `csv` adds each notice's fields. It needs no feed.
- **Exit codes:** it exits 0 without ERROR notices, 1 with at least one, and 2 when validation could not run.
- **Sources:** remote feeds download and authenticate as for `import`. Validation never changes the imported
  dataset or the dashboard.
- **Zips:** as the official validator does, only files at the zip's root are read, and names are compared
  without case (`Stops.txt` is `stops.txt`; of two such entries, the first in the zip is read). Unlike
  `import`, files in a folder of the zip are not read: they are listed on stderr, and a GTFS file in a folder
  is the validator's `invalid_input_files_in_subfolder` ERROR. A zip with two entries of the same name is
  refused. With Node.js 18.15 or later, extraction stops before it would leave less than 512 MiB free on the
  temporary directory's disk.
- **Extension:** it needs the gtfs extension 1.1.0 or later, the build the CLI pins. The community repository
  serves 1.0.2 until it serves 1.1.0; then, with `GTFS_EXTENSION_REPOSITORY=community`, update it with
  `duckdb -c "UPDATE EXTENSIONS (gtfs)"`. The CLI never updates it itself.
- **Memory:** the CLI gets the validation's statements from the extension's `gtfs_validate_sql` and runs
  them one at a time, each committed on its own, so DuckDB frees each working table as soon as a statement
  replaces or empties it, and memory stays bounded: Paris (an 809 MB `stop_times.txt`) validated in 17 s
  with a 4.3 GiB peak on a 16 GiB Apple M4 with a 4096MB memory limit and 2 threads. DuckDB spills what does not
  fit into a private temporary directory in the system's `TMPDIR`, removed afterwards.
  `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` (such as `4GB`) and `GTFS_VIZ_DUCKDB_THREADS` change its memory limit
  (default: DuckDB's own default memory limit, 80% of RAM) and threads (default: 2 at most; fewer use less
  memory), and
  `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` puts the spill on another disk: very large feeds can need a few GiB of
  free disk for it, more on a machine with less RAM, whose default limit is lower. A relative
  `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` resolves against the current directory, and DuckDB's spill files can stay
  there after a failed run. Set it where `TMPDIR` is in memory (a tmpfs `/tmp` on some Linux systems), since
  spilling there saves no memory. On a machine shared with other heavy processes, set a lower
  `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` so that DuckDB spills sooner. An out-of-memory or temp-space error names these settings, and so does a
  DuckDB the system stops with SIGKILL, as it does when memory runs out. A DuckDB that crashes with another
  signal keeps its own error message, followed by the signal's name.

## Dashboard

The dashboard is the CLI mode of the [GTFS Viz](https://github.com/gabrielAHN/gtfs-viz) web app, served
locally on `127.0.0.1`. It is built from gtfs-viz, included here as a git submodule (`gtfs-viz/`), and
bundled in the package, so it works offline.

## Agent skill

```bash
gtfs-tools install-skill anthropic      # or openai, google, generic
npx skills add gabrielAHN/gtfs-tools    # the skill only
```

## Update

```bash
gtfs-tools update            # installs the latest @gabrielahn/gtfs-tools; keeps your data
```

## Development

```bash
git clone --recurse-submodules https://github.com/gabrielAHN/gtfs-tools.git
cd gtfs-tools
npm ci && npm run check && npm run build && npm test
```

`npm run build` also builds the dashboard from the gtfs-viz submodule, which needs yarn 1.x.
[CONTRIBUTING.md](CONTRIBUTING.md) covers the full test setup with a real DuckDB, how to move the
gtfs-viz pin, and how releases work.

## License

MIT
