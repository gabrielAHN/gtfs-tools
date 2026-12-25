---
name: gtfs-tools
description: Import and validate GTFS transit feeds, query station/stop/pathway/route/trip/calendar/shape data, edit connections, nodes, routes, trips, and stop times, compare trip service patterns and schedules, export changes to GTFS CSV, and open a local browser dashboard with the gtfs-tools CLI. Use when working with GTFS data, transit stations, pathways, routes, trips, schedules, or accessibility audits.
license: MIT
metadata:
  author: gabrielahn
  version: "1.6.1"
  repository: gabrielAHN/gtfs-tools
---

# GTFS Tools CLI

Import GTFS feeds, query transit data, browse routes/trips/calendars/shapes, compare trip schedules, edit stations/pathways/routes/trips/stop times, export changes, or open the local dashboard.

## Reference Files

Read these when you need exact column names, SQL syntax, or flag details:

- [references/commands.md](references/commands.md) — All CLI commands with flags and examples
- [references/edits.md](references/edits.md) — Apply trip / schedule / service edits and the changeset format for feeding service changes to the CLI
- [references/tables.md](references/tables.md) — Table and view schemas with column types
- [`gtfs` extension function reference](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-duckdb/functions.md) — every SQL function with a runnable example (markdown)
- [GTFS Tools CLI docs](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-tools/cli/) and the [docs index](https://gtfs-viz-production-f1a4.up.railway.app/docs/llms.txt) — every docs page as markdown
- [references/gtfs-schedule-reference.md](references/gtfs-schedule-reference.md) — GTFS Schedule field reference focused on station parts, pathways, and missing-connection audits
- [references/examples.sql](references/examples.sql) — Practical SQL query examples

## Install

Install the CLI globally and register the skill:

```bash
npm install -g @gabrielahn/gtfs-tools
gtfs-tools install-skill openai
```

Or install only the skill via npx:

```bash
npx skills add gabrielAHN/gtfs-tools
```

Use `anthropic`, `openai`, `google`, or `generic` for the AI provider. Run `gtfs-tools install-skill --list-providers` to see resolved installation paths. `--provider <name>` is equivalent to the positional provider name, and `--target-dir <dir>` overrides the default. Non-interactive use still requires a provider when `--target-dir` is set. An older `gtfs-viz` skill directory next to it is left in place and reported as stale; remove it yourself once this skill is installed.

Use `gtfs-tools h` for general help or `gtfs-tools h <command>` for the same command-specific help as `gtfs-tools help <command>` and `gtfs-tools <command> -h`.

Show or update the installed CLI:

```bash
gtfs-tools --version
gtfs-tools update --check
gtfs-tools update
gtfs-tools update --provider openai
```

`update` preserves the imported dataset and session. Add `--provider` to refresh the installed skill for that provider after the CLI update.

From a checkout of gabrielAHN/gtfs-tools:

```bash
npm ci
npm run build
npm install -g .
```

## Quick Start

```bash
gtfs-tools import /path/to/feed.zip
gtfs-tools status
gtfs-tools stations
gtfs-tools station "Park Street"
gtfs-tools station_pathways "Park Street" --data
```

## Import

```bash
gtfs-tools import /absolute/path/to/feed.zip
gtfs-tools import https://example.com/gtfs/feed.zip
gtfs-tools import s3://my-bucket/gtfs/feed.zip      # also s3a://, s3n://
gtfs-tools import r2://my-bucket/gtfs/feed.zip
```

Use plain or quoted paths or URLs. Do not use backticks. Import is one-shot; a new import replaces the current dataset. Data is stored at `~/.gtfs-viz-cli/current`. Datasets auto-expire after 7 days. Import also starts the local dashboard session and prints its URL (`gtfs-tools status` then shows `Session: running`); when the user wants only data, run `gtfs-tools stop` afterwards.

Remote feeds download to `~/.gtfs-viz-cli/downloads/` first, must be a zip archive and are deleted after the import. Download and validation failures (not a zip, no `stops.txt`) leave the current dataset untouched; a failure during the DuckDB import itself still clears it, as for local files. Query strings (pre-signed URLs) are used for the download but never stored or printed. URLs with an embedded user name or password are refused, and other schemes (`gs://`, `az://`, `hf://`, …) are not supported. An unencoded `@` in an http(s) URL path is refused too: percent-encode it as `%40`, and never put credentials in a URL.

`s3://` and `r2://` objects authenticate through DuckDB secrets: first any matching secret (including persistent ones, e.g. `duckdb -c "CREATE PERSISTENT SECRET (TYPE s3, KEY_ID '…', SECRET '…', REGION 'us-east-1')"`); then, for `s3://`, AWS environment variables, an AWS profile or SSO through a temporary `credential_chain` secret; then an anonymous request. `r2://` needs `CREATE PERSISTENT SECRET (TYPE r2, KEY_ID '…', SECRET '…', ACCOUNT_ID '…')`. MinIO and other S3-compatible stores use an s3 secret with `ENDPOINT`, `URL_STYLE 'path'` and `USE_SSL`. Never ask the user to paste secret values into a command you run; ask them to create the secret themselves.

## Validate

```bash
gtfs-tools validate <feed.zip|directory|https://…|s3://…|r2://…>
gtfs-tools validate /absolute/path/to/feed.zip
gtfs-tools validate /absolute/path/to/feed/ --date 2026-06-01
gtfs-tools validate https://example.com/gtfs/feed.zip --format json
gtfs-tools validate s3://my-bucket/gtfs/feed.zip --format csv
gtfs-tools validate --rules --format json
```

Validation runs the gtfs extension's validation statements (from `gtfs_validate_sql`) one at a time, so memory stays bounded: Paris (an 809 MB `stop_times.txt`) validated in 17 s with a 4.3 GiB peak on a 16 GiB Apple M4 with a 4096MB memory limit and 2 threads. Without `GTFS_VIZ_DUCKDB_MEMORY_LIMIT`, DuckDB's own default memory limit (80% of RAM) applies; a machine with less RAM gets a lower limit and spills more. DuckDB spills into a private temporary directory that is removed afterwards. They are the MobilityData GTFS validator's rules for stops, pathways, routes, trips, stop_times, shapes, calendar and calendar_dates only (not agency, feed_info, frequencies, transfers, fares or flex). It never changes the imported dataset, so it does not need `import` first. The default output is a summary table by rule. `--format json` is shaped like the official validator's `report.json`: `{"summary": {"validator", "dateForValidation", "gtfsInput", "counts": {"errors", "warnings", "infos"}}, "notices": [{"code", "severity", "totalNotices", "sampleNotices"}]}`, where `sampleNotices` holds every notice of the code, not a sample: a large feed's report is megabytes, so save it to a file and filter it with a script. `--format csv` is one row per notice (`code,severity,filename,csv_row_number,notice`). `--date` sets the date validated for (default: today). `validate --rules` (no feed) lists every notice code it can report with its severity and summary; `--format json` adds each notice's fields and their types, and `--format csv` the field names, so use it to explain a code or to see which fields a notice carries. To validate the imported feed, give `validate` its source again: `gtfs-tools status` prints it as `Source:` (an absolute path or URL); `Dataset:` is only the file name. A remote source is stored without its query string, so give a pre-signed URL again in full, and an s3:// or r2:// key with spaces or invisible characters is shown percent-encoded, so give the original key. As the official validator does, it reads only the files at a zip's root (names compared without case); files in a folder of the zip are listed on stderr and not read, unlike `import`, and a GTFS file in a folder is the validator's `invalid_input_files_in_subfolder` ERROR. It exits 0 without ERROR notices, 1 with at least one, and 2 when validation could not run. It needs the gtfs extension 1.1.0 or later; if it reports an older one, tell the user to run `duckdb -c "UPDATE EXTENSIONS (gtfs)"` themselves. On a machine shared with other heavy processes (or one that stops large processes), set a lower `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` (such as `4GB` on a 16 GB machine) so that DuckDB spills sooner. If it runs out of memory or temp space, rerun with a smaller `GTFS_VIZ_DUCKDB_THREADS` (such as 1) or `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` on a disk with a few GiB free; raise `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` only when one was set, since the default already has most of the RAM. If the system stops DuckDB with SIGKILL, rerun with `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` below DuckDB's default (such as `4GB` on a 16 GB machine) or below the one set, and `GTFS_VIZ_DUCKDB_THREADS=1`, so that it spills sooner. A relative `GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` resolves against the current directory, and DuckDB's spill files can stay there after a failed run.

### Fix a feed

```bash
gtfs-tools validate /absolute/path/to/feed.zip --fixes                                   # what can be fixed, by rule
gtfs-tools validate /absolute/path/to/feed.zip --fixes --format json                     # every edit
gtfs-tools validate /absolute/path/to/feed.zip --fix all --output /absolute/path/to/fixed.zip
gtfs-tools validate /absolute/path/to/feed.zip --fix invalid_date,duplicate_key --output /absolute/path/to/fixed.zip
```

`--fixes` lists the edits that clear errors and warnings the feed's own data can answer (dates and times written another way, ids that differ in case, names in capitals, repeated rows, values GTFS does not allow, equal distances along a shape) and changes nothing. With `--format json` each edit is `{"code", "severity", "filename", "csvRowNumber", "action", "field", "oldValue", "newValue", "description", "notice"}`: `action` is `update` or `delete`, and `csvRowNumber` is the line of the file the record ends on. `--fix` makes them in a new copy, never in the feed, validates the copy and prints each code's notices before and after; its exit code is about the copy. The other notices need a person, or data the feed does not have. Both need the gtfs extension 1.2.0 or later.

Show the user the `--fixes` list before you run `--fix`, and say what is left afterwards. Look at names most (`mixed_case_recommended_field`): capitals hide how a name is spelled, so the fix is the likeliest spelling, taken from the feed's other names and common street words (`LASALLE` becomes `Lasalle`). Reading more values can bring up notices that were hidden before, such as a trip that is too fast once its times are readable. It can also make more fixes possible, because a row that could not be read may have held another answer: run `--fixes` on the copy too.

### Debug a notice

To show the user the data a notice is about, import the same feed (`gtfs-tools import <feed>`; `validate` itself does not need it), read the notice's fields from `--format json`, and open the view that holds the fault. `gtfs-tools validate --rules --format json` gives the fields of any code not in this table:

| Notices (fields) | Look with |
| --- | --- |
| A service's calendar: `expired_calendar`, `service_extends_far_in_the_future`, `service_has_no_active_day_of_the_week`, `big_gap_in_service` (`serviceId`; `big_gap_in_service` adds `gapStartDate`, `gapEndDate`) | `gtfs-tools calendar <serviceId> --data` (start and end date, weekdays, exception dates). `gapStartDate` and `gapEndDate` are the service days on either side of the gap, and `gapDurationDays` counts the days strictly between them. Service days are the calendar rows' weekdays inside their date ranges, plus added dates (exception_type 1), minus removed dates (exception_type 2). Removed dates inside the gap make one, and so do added dates far outside the calendar's date range. |
| A trip's stop times: `fast_travel_between_consecutive_stops`, `fast_travel_between_far_stops` (`tripId`, `stopSequence1`, `stopSequence2`), `stop_time_with_only_arrival_or_departure_time` (`tripId`, `stopSequence`), `stop_time_with_arrival_before_previous_departure_time` (`tripId`, `csvRowNumber`, `prevCsvRowNumber`, `arrivalTime`, `departureTime`: the stop time at stop_times.txt row `csvRowNumber` arrives at `arrivalTime`, before the previous one, row `prevCsvRowNumber`, departs at `departureTime`; the notice pads times to `HH:MM:SS`, the feed may not), `unsorted_stop_times` (`tripId`, `startCsvRowNumber`, `endCsvRowNumber`: stop_times.txt rows) | `gtfs-tools trip <tripId> --data` (stop sequence, stop, arrival and departure times); `--view timeline` opens it |
| A trip's distances: `decreasing_or_equal_stop_time_distance` (`tripId`, `stopSequence`, `prevStopSequence`, `shapeDistTraveled`, `prevShapeDistTraveled`) | `gtfs-tools query --sql "SELECT stop_sequence, stop_id, shape_dist_traveled FROM stop_times WHERE trip_id = '<tripId>' ORDER BY stop_sequence"` (`trip --data` does not show distances) |
| A trip and its shape: `stop_too_far_from_shape` (`tripId`, `shapeId`, `stopId`), `stops_match_shape_out_of_order` (`tripId`, `shapeId`, `stopId1`, `stopId2`), `trip_distance_exceeds_shape_distance` (`tripId`, `shapeId`) | `gtfs-tools trip <tripId> --view map --url-only` |
| A shape alone: `decreasing_shape_distance`, `equal_shape_distance_diff_coordinates`, `equal_shape_distance_same_coordinates` (`shapeId`, `shapePtSequence`, `prevShapePtSequence`) | `gtfs-tools shapes <shapeId> --data` (its points in order, with `shape_dist_traveled`) |
| A trip's fields: `missing_bike_allowance`, `trip_headsign_matches_intermediate_stop` (`tripId`) | `gtfs-tools trip <tripId> --data --view info` |
| Two trips: `duplicate_trips` (`tripId1`, `tripId2`), `block_trips_with_overlapping_stop_times` (`tripIdA`, `tripIdB`) | `gtfs-tools trip <first> --compare <second> --data` |
| A route's fields: `route_color_contrast`, `route_short_name_too_long`, `same_name_and_description_for_route` (`routeId`) | `gtfs-tools routes --id <routeId> --data` |
| Stops: `stop_without_stop_time`, `missing_stop_name`, `station_with_parent_station` and others (`stopId`); `stops_too_close`, `stations_too_close` (`stopId1`, `stopId2`); `child_stop_too_far_from_parent_station` (`childStopId`, `parentStationId`); `stop_too_close_to_non_parent_station` (`stopId`, `stationId`) | `gtfs-tools query --sql "SELECT * FROM stops WHERE stop_id = '<stopId>'"`, which matches the id exactly (`stop-info --id` searches standalone stops first and also matches ids that contain the value, so for a platform it can show another stop; `stops --id <stopId> --data` also returns a platform or entrance, which the plain `stops` list leaves out) |
| Pathways: `pathway_loop`, `pathway_to_wrong_location_type`, `pathway_to_platform_with_boarding_areas`, `pathway_to_stop_with_access_outside_of_station_pathways` (`pathwayId`, `stopId`); `irrelevant_max_slope_set_for_pathway_mode` (`pathwayId`); `pathway_unreachable_location`, `pathway_dangling_generic_node` (`stopId`, `parentStation`: for a boarding area, its platform); `bidirectional_exit_gate` (only `csvRowNumber`, a pathways.txt line) | `gtfs-tools query --sql "SELECT * FROM pathways WHERE pathway_id = '<pathwayId>'"`; for a stop, `gtfs-tools query --sql "SELECT * FROM pathways WHERE from_stop_id = '<stopId>' OR to_stop_id = '<stopId>'"`; for `bidirectional_exit_gate`, read line `csvRowNumber` of pathways.txt as for the row notices below |

Row notices (`invalid_color`, `invalid_time`, `invalid_date`, `missing_required_field` and the other notices with `filename`, `csvRowNumber`, `fieldName` and, when they have one, `fieldValue`) name no trip, route, stop or service. Read line `csvRowNumber` of `filename` in the feed (`csvRowNumber` is the line number in the file; for a row whose quoted value spans lines, it is the row's last line), for example `unzip -p <feed.zip> routes.txt | sed -n '<csvRowNumber>p'`, and take the id from that row. Notices without `filename` give `csvRowNumber` (and `csvRowNumber1`, `csvRowNumber2`, `csvRowNumberA`, `csvRowNumberB`, `prevCsvRowNumber`) as a line of the file whose row they are about: stops.txt for stop and station notices (`pathway_unreachable_location`, `pathway_dangling_generic_node` and `location_with_unexpected_stop_time` included; the last gives its stop_times.txt line as `stopTimeCsvRowNumber`), pathways.txt for the other pathway notices, stop_times.txt for a stop time's, trips.txt for a trip's, routes.txt for a route's, shapes.txt for a shape's, and calendar.txt for a service's (calendar_dates.txt when the service is only there); the CSV report leaves their `filename` empty. The imported tables' `row_id` is not the CSV row number. Quote the value as the feed has it. File notices (`missing_required_file`, `missing_recommended_file`, `unknown_column`) name only a file or column; `duplicate_key` names two rows of one file (`oldCsvRowNumber`, `newCsvRowNumber`); `foreign_key_violation`'s `fieldValue` is an id that `childFilename` row `csvRowNumber` uses and `parentFilename` lacks. Name the fields at fault and the command that shows them; do not guess a different row when a notice's row cannot be found.

## Browse & Filter

Filter stations or stops directly in the CLI:

```bash
gtfs-tools stations                                # All stations
gtfs-tools stations --name "Park"                  # Name contains "Park"
gtfs-tools stations --pathways "no"                # No pathways
gtfs-tools stations --wheelchair "accessible"      # Accessible
gtfs-tools stations --station-id place-pktrm       # Exact ID
gtfs-tools stations --name "Park" --pathways "yes" # Combined

gtfs-tools stops                                   # All standalone stops
gtfs-tools stops --name "Albany"                    # Name contains "Albany"
gtfs-tools stops --location-type "Stop"             # By type
gtfs-tools stops --wheelchair "unknown"             # By wheelchair status
```

```bash
gtfs-tools trips                                   # Open trips view
gtfs-tools trips --route R1 --data                 # Trips for a route
gtfs-tools trip trip-123 --data                    # Stop times for a trip
gtfs-tools trip trip-123 --view timeline           # Open timeline view
gtfs-tools trip trip-123 --compare trip-456        # Compare two trips

gtfs-tools calendar --data                         # List all services
gtfs-tools calendar SAT-1 --data                   # Calendar for a service

gtfs-tools shapes --data                           # List all shapes
gtfs-tools shapes shape-123 --data                 # Points for a shape
```

Add `--format json` for JSON output.

## Dashboard

Commands open the dashboard by default. Add `--data` to print rows instead.

```bash
gtfs-tools station "Park Street"                    # Opens station info
gtfs-tools station "Park Street" --data             # Prints rows
gtfs-tools stop-info "Trade Center"                 # Opens stop map with popup + zoom
gtfs-tools station_connections "Park Street"         # Opens flow graph
gtfs-tools station_pathways place-pktrm --node-id node-pktrm-stair7-gl
gtfs-tools view --view stations/map --map-focus 42.355,-71.06,12
gtfs-tools view --view export --url-only
```

Return the printed dashboard URL to the user.

## Station Lookup

```bash
gtfs-tools station "Park Street"
gtfs-tools station --id place-pktrm --data
gtfs-tools station --id place-pktrm --format json
```

Use `--station-id` or `--station-name` when the value type is known. Use `--selected-station` or the positional argument when it could be either.

## Pathways & Connections

```bash
gtfs-tools station_connections "Park Street" --data
gtfs-tools station_pathways "Park Street" --data
gtfs-tools station_pathways place-pktrm --node-id node-pktrm-stair7-gl --data
```

`--node-id` targets platforms, exits/entrances, or pathway nodes within a station.

When checking for missing station pieces or broken internal connectivity, use station-part and network functions only. Start with `get_station_stops(station_id)`, then inspect `get_station_pathways(station_id)`, `get_station_routes(station_id)`, `find_shortest_path`, or `find_reachable_stops`. Do not audit station-internal connectivity from `StopsTable`, because that table is for standalone stops. See [references/gtfs-schedule-reference.md](references/gtfs-schedule-reference.md).

## Routes & Service

```bash
gtfs-tools routes                                   # List all routes
gtfs-tools routes --type Bus                        # Filter by type
gtfs-tools routes --route-name "Metro"              # Filter by name
gtfs-tools routes --route-id ROUTE_ID               # Filter by ID
gtfs-tools route "Line 1"                           # Open route info
gtfs-tools route --route-id ROUTE_ID --data         # Print route data
gtfs-tools route "Line 1" --view service            # Open service view
```

## Trips & Stop Times

```bash
gtfs-tools trips --data                             # List all trips
gtfs-tools trips --route R1 --data                  # Trips for a route
gtfs-tools trip trip-123 --data                     # Stop times with stop names
gtfs-tools trip trip-123 --data --view info          # Trip metadata
gtfs-tools trip trip-123 --view timeline             # Open timeline view
gtfs-tools trip trip-123 --view map                  # Open map view
gtfs-tools trip trip-123 --compare trip-456 --data   # Compare stop times
gtfs-tools trip trip-123 --compare trip-456,trip-789 --view map # Compare 3 trips on map
gtfs-tools trips --compare trip-1,trip-2,trip-3      # Compare trips in dashboard
```

Views: `timetable` (default), `timeline` (time chart), `map` (location), `info` (metadata with --data).

## Calendar & Shapes

```bash
gtfs-tools calendar --data                          # List services with trip counts
gtfs-tools calendar --route R1 --data               # Services for a route
gtfs-tools calendar SAT-1 --data                    # Calendar + dates for a service
gtfs-tools shapes --data                            # List shapes with point counts
gtfs-tools shapes --route R1 --data                 # Shapes for a route
gtfs-tools shapes shape-123 --data                  # Points for a shape
```

## Route Line Bands

```bash
gtfs-tools route-bands                              # Build parallel route-line bands (Separate Route(s))
gtfs-tools route-bands --data                       # Print band_rows, routes, widest_bundle
gtfs-tools route-bands --status --data              # Report existing band counts without rebuilding
```

Builds `RouteShapeBandsTable` from the GTFS `shapes` alone: routes sharing a
corridor are converged onto one centreline and given lateral lanes so the
dashboard's Separate Route(s) view draws them as parallel bands. Use this rather
than `query` to run the corridor macros — they need a writable spatial session.

## Station Routes & Pathfinding

```bash
gtfs-tools station_routes "South Station" --data
gtfs-tools station_routes "South Station" --data --time-interval 60
gtfs-tools station_routes "South Station" --data --connection-type "Exit/Entrance"
gtfs-tools station_routes "South Station" --data --node-id door-sstat-dewey
gtfs-tools station_shortest_route "South Station" --data
```

`station_shortest_route` finds the fastest entrance-to-exit route by time.

## Data Editing (Connections)

```bash
gtfs-tools add_connection --from NODE_A --to NODE_B --traversal-time 45
gtfs-tools add_connection --from NODE_A --to NODE_B --bidirectional --pathway-mode 2 --stair-count 12
gtfs-tools update_connection --pathway-id PATHWAY_ID --traversal-time 60
gtfs-tools delete_connection --pathway-id PATHWAY_ID
```

Pathway modes: 1=walkway, 2=stairs, 3=moving sidewalk, 4=escalator, 5=elevator, 6=fare gate, 7=exit gate.

Find pathway IDs first:

```bash
gtfs-tools station_pathways "Park Street" --data
gtfs-tools query --sql "SELECT pathway_id, from_stop_id, to_stop_id, traversal_time FROM PathwaysView WHERE from_stop_id LIKE '%pktrm%'"
```

## Data Editing (Nodes)

```bash
gtfs-tools add_node --stop-id NEW_ID --lat 42.35 --lon -71.06 --parent-station place-pktrm
gtfs-tools add_node --stop-id door-new --stop-name "New Entrance" --lat 42.35 --lon -71.06 --location-type "Exit/Entrance" --parent-station place-pktrm
gtfs-tools update_node --stop-id NODE_ID --stop-name "Main Lobby"
gtfs-tools delete_node --stop-id NODE_ID
```

Location types: Station, Stop, Exit/Entrance, Generic Node, Boarding Area.

Find stop IDs first:

```bash
gtfs-tools query --name station-stops --args-json '{"stationId":"place-pktrm"}' --data
```

## Editing Trips, Schedules & Service

Apply service changes (e.g. from an alerts page) to the imported feed. The CLI does not read alerts
— you translate the change into edits. See [references/edits.md](references/edits.md) for the full
changeset format, the read → check → confirm → implement → review workflow, and the **alert-validation
report format** (in-data status + alert description + source link + a clickable, CLI-validated
dashboard link). It also covers **rerouting a trip onto another line** (e.g. "A/C run via the F") with
`gtfs-tools reroute` — which splices the donor route's stops in with scaled timing rather than just
skipping stops — and viewing it with `gtfs-tools trip <id> --compare <donor_trip> --view map`.

```bash
gtfs-tools add_trip --trip-id T2 --route-id R1 --service-id WKD --headsign "Uptown Express" --direction-id 0
gtfs-tools update_trip --trip-id T2 --headsign "Express"        # only given fields change
gtfs-tools delete_trip --trip-id T2                             # cascades to stop_times

gtfs-tools set_stop_times --trip-id T2 --stops-json '[{"stop_sequence":1,"stop_id":"S1","arrival_time":"09:00:00","departure_time":"09:00:00"}]'
gtfs-tools reroute --trip A_TRIP   # open the affected trip directly in the reroute form
gtfs-tools reroute --trip A_TRIP --via F_TRIP --from "W 4 St-Wash Sq" --to "Jay St-MetroTech"   # run A via the F between those stops
gtfs-tools remove_stops --trip T2 --stops "Spring St,Canal St"                # skip/express, station bypass
gtfs-tools truncate_trip --trip T2 --to "14 St"                                # short-turn / ends early
gtfs-tools split_trip --trip T2 --gap-from "Crescent St" --gap-to "Broadway Junction" --new-trip-id T2_SEC2  # two-section split

gtfs-tools add_calendar --service-id WKND --days sat,sun --start-date 20260101 --end-date 20261231
gtfs-tools update_calendar --service-id WKD --days mon,tue,wed,thu,fri,sat
gtfs-tools delete_calendar --service-id WKND

gtfs-tools add_calendar_date --service-id WKD --date 20260906 --exception-type 1   # 1=add, 2=remove service on date
gtfs-tools delete_calendar_date --service-id WKD --date 20260906
```

## Apply a Changeset (batch / mass edits)

Feed many edits at once from JSON — the primary way to apply a set of service changes:

```bash
gtfs-tools apply changeset.json
gtfs-tools apply --json '{"ops":[{"op":"trip.add","trip_id":"T2","route_id":"R1","service_id":"WKD"}]}'
cat changeset.json | gtfs-tools apply --stdin
```

Op types: `trip.add|update|delete`, `stop_times.set`, `calendar.add|update|delete`,
`calendar_date.add|delete`. Full schema and examples in [references/edits.md](references/edits.md).

Review pending edits:

```bash
gtfs-tools edits                                    # Categorized summary of all pending edits
gtfs-tools edits --trip trip-123                    # Original vs edited stop_times for one trip
gtfs-tools edits --url-only                         # Open Edits & Export by category
gtfs-tools edits --trip trip-123 --compare-view map --url-only # Expand a reroute map comparison
gtfs-tools edits --view table --trips-page 3 --trips-page-size 20 --url-only
gtfs-tools edit_table                               # Show all edit tables (raw rows)
gtfs-tools edit_table stop_times                    # Show stop time edits
gtfs-tools edit_table calendar                      # Show calendar edits
gtfs-tools edit_table calendar_dates                # Show calendar exception-date edits
gtfs-tools edit_table trips                         # Show trip edits
```

Dashboard table positions are URL-backed. Use `--page` and `--page-size` for ordinary tables,
`--services-page` and `--service-trips-page` for route service, and file-specific flags such as
`--trips-page` or `--calendar-dates-page` for Edits & Export. Generated links preserve those values
when opening a row and returning to its table.

## Export

Export edited GTFS data as text files. Merges edits with original data (same as the dashboard export).

```bash
gtfs-tools export                           # stops, pathways, routes, trips, stop_times, calendar, calendar_dates
gtfs-tools export --output ./exported       # Export to specific directory
gtfs-tools export --no-pathways             # Skip pathways.txt
gtfs-tools export --no-trips                # Skip trips.txt
gtfs-tools export --no-stop-times           # Skip stop_times.txt
gtfs-tools export --no-calendar             # Skip calendar.txt + calendar_dates.txt
gtfs-tools export --force                   # Export even with no pending edits
```

## Cleanup

```bash
gtfs-tools stop                             # Stop the dashboard session
gtfs-tools restart                          # Stop session and remove local import
gtfs-tools clean                            # Stop daemon + delete all local data
```

`clean` removes `~/.gtfs-viz-cli/` (DuckDB database, feed zip, session state). The dashboard daemon also auto-exits after 30 minutes of inactivity.

## SQL Queries

```bash
gtfs-tools query --sql "SELECT * FROM StationsTable"
gtfs-tools query --sql "SELECT stop_id, stop_name FROM get_station_stops('place-pktrm')"
gtfs-tools query --name station-info --args-json '{"stationId":"place-pktrm"}' --data
gtfs-tools query --name stations --data
```

See the [function reference](https://gtfs-viz-production-f1a4.up.railway.app/docs/gtfs-duckdb/functions.md) for all available functions and [references/examples.sql](references/examples.sql) for practical queries.

The extension's validation functions (gtfs 1.1.0 or later):

- `PRAGMA gtfs_validate('<directory>'[, '<YYYY-MM-DD>'])` validates a directory of .txt files (not a zip) and returns `severity`, `code`, `total_notices`, errors first. It keeps every notice in the temporary table `gtfs_validation_notices` (`code`, `severity`, `filename`, `csv_row_number` BIGINT, `notice` JSON), which lasts until the DuckDB session ends.
- `gtfs_validate_sql('<directory>'[, '<date>'])` returns the statements the pragma runs, without running them: `step`, `section` (schema, begin, load, missing or finish), `file`, `sql`.
- `gtfs_validation_rules()` needs no tables and returns one row per notice code: `code`, `severity`, `owners` (VARCHAR[] of rule groups: core, stops, stoptimes, shapes, routescal, generated; `stops` holds the pathway rules too), `reachable` (BOOLEAN), `notice_fields` and `notice_field_types` (VARCHAR[]), `summary`. Filter a list column with `list_contains(owners, 'stops')`, not `IN`.

Validate with `gtfs-tools validate`: it runs those statements one at a time so memory stays bounded, and reads zips and remote feeds. `gtfs-tools query --sql` runs its SQL in one DuckDB process and prints the rows of the last statement that returns rows, so `gtfs-tools query --sql "PRAGMA gtfs_validate('/abs/feed/', '2026-06-01'); SELECT code, filename, csv_row_number, notice FROM gtfs_validation_notices" --format json` works for a small directory, but the table is gone in the next `query` call. `query`'s table output cuts long cells; add `--format json` for lists such as `notice_fields`: `gtfs-tools query --sql "SELECT code, notice_fields FROM gtfs_validation_rules() WHERE list_contains(owners, 'stops')" --format json` works on any imported dataset, and `gtfs-tools validate --rules --format json` without one. In a plain DuckDB CLI: `duckdb -c "INSTALL gtfs FROM community; LOAD gtfs; PRAGMA gtfs_validate('/abs/feed/'); SELECT * FROM gtfs_validation_notices LIMIT 5;"`.

## DuckDB Extension

The CLI loads the `gtfs` [DuckDB community extension](https://duckdb.org/community_extensions/extensions/gtfs) for station analysis, pathway queries, pathfinding and, from 1.1.0, validation.

Every CLI DuckDB session reduces its worker count, uses DuckDB's own default memory limit (80% of RAM),
disables insertion-order preservation, and can spill beside the persistent database. Override these
defaults with `GTFS_VIZ_DUCKDB_THREADS`, `GTFS_VIZ_DUCKDB_MEMORY_LIMIT`, or
`GTFS_VIZ_DUCKDB_TEMP_DIRECTORY` when a workload needs a different limit. On a machine shared with other
heavy processes, set a lower `GTFS_VIZ_DUCKDB_MEMORY_LIMIT` (such as `4GB` on a 16 GB machine).

## Agent Rules

- Use absolute paths for files outside the repo. Quote paths with spaces.
- Return the printed dashboard URL unless the user asked for `--data`.
- Use `gtfs-tools status` to verify which dataset is loaded.
- Datasets auto-expire after 7 days; reimport if expired.
- Read [references/commands.md](references/commands.md) for exact flag names when constructing commands.
- Read [references/tables.md](references/tables.md) for column names when writing SQL.
- Use `gtfs-tools edits --trip <id> --compare-view map --url-only` for a direct reroute verification
  link in Edits & Export; use `gtfs-tools trip <id> --compare <donor> --view map --url-only` to compare
  affected and donor trips.
- Use `gtfs-tools reroute --trip <id>` to open the selected trip's reroute form. A complete
  `gtfs-tools reroute --trip <id> --via <donor> --from <station> --to <station>` opens the edited trip
  after applying the splice; add `--url-only` for a link without browser navigation or `--data` for
  terminal-only operation.

## Extension prerequisite

By default the CLI loads the gtfs 1.1.0 build it pins: on first use it downloads the build for the DuckDB platform from the [gtfs-duckdb v1.1.0 release](https://github.com/gabrielAHN/gtfs-duckdb/releases/tag/v1.1.0) to `~/.gtfs-viz-cli/extensions/`, checks it against the SHA-256 the CLI pins, and loads it by path with `duckdb -unsigned` (DuckDB loads only extensions it signed, its core and community builds; as `-unsigned` skips every extension's check, every command, `validate` included, first loads spatial in a DuckDB process that checks it, installing it once if it is missing, and the `-unsigned` processes download no extension on their own, so SQL run with `query` should `LOAD` extensions, not `INSTALL` them: an `INSTALL … FROM` or `UPDATE EXTENSIONS` there downloads without a signature check). It needs a DuckDB v2.0.0 CLI (`duckdb --version`) and never installs gtfs into DuckDB's extension directory, so a gtfs installed earlier from the community repository stays as it is. A download that does not match is neither saved nor loaded. Set `GTFS_EXTENSION_REPOSITORY=community` to install the signed community build instead (`INSTALL gtfs FROM community`), or to an `https://…` repository to use another source. A dataset keeps the source it was imported with. If gtfs is already installed from a different repository than `GTFS_EXTENSION_REPOSITORY` names, run `duckdb -c "FORCE INSTALL gtfs FROM community"` or set `GTFS_EXTENSION_REPOSITORY` to the original repository; the CLI never forces a reinstall.
