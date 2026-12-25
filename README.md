# GTFS Tools

[![npm @gabrielahn/gtfs-tools](https://img.shields.io/npm/v/@gabrielahn/gtfs-tools?label=%40gabrielahn%2Fgtfs-tools)](https://www.npmjs.com/package/@gabrielahn/gtfs-tools)
[![Release](https://img.shields.io/github/v/release/gabrielAHN/gtfs-tools)](https://github.com/gabrielAHN/gtfs-tools/releases)

A command-line tool for GTFS transit feeds, built on DuckDB and the `gtfs`
[DuckDB extension](https://duckdb.org/community_extensions/extensions/gtfs).

**[Docs](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-tools/cli/)** ·
**[Web app](https://gtfs-viz-production-f1a4.up.railway.app)** ·
**[Agent skill](https://gtfs-viz-production-f1a4.up.railway.app/docs/agents/)** ·
**[Changelog](CHANGELOG.md)**

## Features

- **Import** a GTFS zip from a file, a URL or an S3/R2 bucket into a local DuckDB database.
- **Validate** a feed with the [MobilityData GTFS validator](https://github.com/MobilityData/gtfs-validator)'s
  rules, as a summary, JSON or CSV, and **fix** what the feed's own data can answer in a copy of it.
- **Explore** stations, stops, routes, trips, services, shapes and pathways, and compare trips.
- **Edit** trips, stop times, calendars, stops and pathways (reroutes, skipped stops, short turns, changesets),
  then **export** the edited feed as GTFS CSV.
- **Dashboard:** every view opens in the [GTFS Viz](https://github.com/gabrielAHN/gtfs-viz) web app, bundled and
  served locally, so it works offline.
- **Agent skill:** teaches an AI agent the commands.

## Install

```bash
npm install -g @gabrielahn/gtfs-tools      # command: gtfs-tools
```

Needs Node.js 18+ and the [DuckDB CLI](https://duckdb.org/docs/installation) **v2.0.0**, on `PATH` or set as
`DUCKDB_BIN`. Until DuckDB's community repository serves gtfs 1.1.0, the CLI downloads the unsigned gtfs 1.1.0
build from the [gtfs-duckdb v1.1.0 release](https://github.com/gabrielAHN/gtfs-duckdb/releases/tag/v1.1.0),
checks it against a pinned SHA-256 and loads it with `duckdb -unsigned`; set
`GTFS_EXTENSION_REPOSITORY=community` for the signed community build.

## Quick start

```bash
gtfs-tools import ./feed.zip               # or https://…, s3://…, r2://…
gtfs-tools validate ./feed.zip             # check it against the validator's rules
gtfs-tools validate ./feed.zip --fixes     # what can be fixed; --fix all --output fixed.zip writes a copy
gtfs-tools stations --name "Park"          # opens the dashboard; add --data for a table
gtfs-tools examples                        # every command, with examples
gtfs-tools install-skill anthropic         # the agent skill (or openai, google, generic)
gtfs-tools update                          # the latest version; keeps your data
```

Never put credentials in a URL: buckets use
[DuckDB secrets](https://duckdb.org/docs/stable/configuration/secrets_manager), and an `@` in an http(s) path is
written `%40`. `gtfs-tools h <command>` shows a command's full help, and the
[docs](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-tools/cli/) cover every command and setting.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
