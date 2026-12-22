import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

// gtfs-tools' default gtfs extension until the DuckDB community repository serves gtfs 1.1.0: the build of the
// gtfs-duckdb v1.1.0 tag (commit d179d66) attached to its GitHub release. DuckDB does not sign it, so the CLI
// checks each download, and the cached file once per gtfs-tools process before its first DuckDB process, against
// the SHA-256 pinned here, then loads it by path with `duckdb -unsigned`. -unsigned turns off DuckDB's signature
// check for every extension of that process, so those processes never download one, and the runner first loads
// their other extension, spatial, in a process that checks signatures (checkPinnedGtfsDependencies).
// GTFS_EXTENSION_REPOSITORY=community selects the signed community build instead.
export const PINNED_GTFS_SOURCE = "release";
export const PINNED_GTFS_VERSION = "1.1.0";
export const PINNED_GTFS_DUCKDB = "v2.0.0";
export const PINNED_GTFS_RELEASE = "https://github.com/gabrielAHN/gtfs-duckdb/releases/download/v1.1.0";

export type PinnedGtfsBuild = { asset: string; gzSha256: string; sha256: string };

// By DuckDB platform (PRAGMA platform): the release asset, the SHA-256 of the .gz download and of the extension.
export const PINNED_GTFS_BUILDS: Readonly<Record<string, PinnedGtfsBuild>> = Object.freeze({
  linux_amd64: {
    asset: "gtfs-v2.0.0-linux_amd64.duckdb_extension.gz",
    gzSha256: "fea0752528ffba0357683a5efb9112746ee092bed755c3be69efc1ed4b204d62",
    sha256: "2ef0604110b15d4cd9a7194f097531bb04a6539087449b4ec5806b07c11ae56e",
  },
  linux_arm64: {
    asset: "gtfs-v2.0.0-linux_arm64.duckdb_extension.gz",
    gzSha256: "2ff69386493fe054a9b0156292daf818b67d052b3937aff4f959317b8bd9ee9d",
    sha256: "2e817478466afb7a18258a542ad07229eb335bf28b847b4fdd0b47e7db2b9450",
  },
  osx_amd64: {
    asset: "gtfs-v2.0.0-osx_amd64.duckdb_extension.gz",
    gzSha256: "d2acd7882ccb95272d2daf75f19f2196ad9ec5ce12ddcc07708f0702c1b2651c",
    sha256: "1ebb62942d9577f8b5cdc8956a0aa29afc714b5b1ae75133d53556657bf462b3",
  },
  osx_arm64: {
    asset: "gtfs-v2.0.0-osx_arm64.duckdb_extension.gz",
    gzSha256: "fd22ea6e68723a7f710a538f921c2de0e4d8160cbe472e41ba82d4f8d5fc6fbe",
    sha256: "9d3707dfe5067bb3a87d0a8225770cbbe6375eac51dda3c31449012f7329df8d",
  },
  windows_amd64: {
    asset: "gtfs-v2.0.0-windows_amd64.duckdb_extension.gz",
    gzSha256: "da7173b7bfa3fd31c303326373d115ef6bbca179a2aca8136b4fa6b643fb29d8",
    sha256: "611759b88e44bab4c4ee38d1c9e11999bcd549155e73b2c6ee4b2343e3b9a980",
  },
  windows_amd64_mingw: {
    asset: "gtfs-v2.0.0-windows_amd64_mingw.duckdb_extension.gz",
    gzSha256: "3d1c48a4e60561d7c45262681b5a30a43f2e5f3d6b7f03b76a3c85efb68d679c",
    sha256: "e2d75c3565e09ee18385440a8520a9cb24215cd35de04abecc49a9b3746b0fd8",
  },
});

export type DuckDbEngine = { version: string; platform: string };

export type PinnedGtfsOptions = {
  home?: string;
  fetch?: typeof fetch;
  builds?: Readonly<Record<string, PinnedGtfsBuild>>;
  release?: string;
};

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const OPT_OUT =
  "Set GTFS_EXTENSION_REPOSITORY=community to install the signed gtfs build from the DuckDB community repository instead (gtfs 1.0.2, without validate, until it serves 1.1.0); a dataset imported with the pinned build keeps it until it is imported again.";

// Where the verified extension is kept: ~/.gtfs-viz-cli/extensions/gtfs-1.1.0/<DuckDB version>/<platform>/.
export const pinnedGtfsPath = (engine: DuckDbEngine, home = os.homedir()) =>
  path.join(home, ".gtfs-viz-cli", "extensions", `gtfs-${PINNED_GTFS_VERSION}`, engine.version, engine.platform, "gtfs.duckdb_extension");

// Files already checked in this process, so a dashboard that runs one DuckDB process per query hashes the file once.
const verified = new Set<string>();

// The path of the pinned gtfs extension for this DuckDB, downloading and checking it when the cached file is
// missing or does not match its SHA-256. Never returns a file that does not match.
export const ensurePinnedGtfs = async (engine: DuckDbEngine, options: PinnedGtfsOptions = {}): Promise<string> => {
  const builds = options.builds ?? PINNED_GTFS_BUILDS;
  if (engine.version !== PINNED_GTFS_DUCKDB) {
    throw new Error(
      `gtfs-tools loads gtfs ${PINNED_GTFS_VERSION} built for DuckDB ${PINNED_GTFS_DUCKDB}, and the DuckDB CLI is ${engine.version}. Install the DuckDB ${PINNED_GTFS_DUCKDB} CLI or set DUCKDB_BIN to it (check duckdb --version).`,
    );
  }
  if (!Object.hasOwn(builds, engine.platform)) {
    throw new Error(
      `gtfs-tools has no gtfs ${PINNED_GTFS_VERSION} build for the DuckDB platform ${engine.platform} (it has ${Object.keys(builds).join(", ")}). Set GTFS_EXTENSION_REPOSITORY=community, or to a gtfs repository URL.`,
    );
  }
  const build = builds[engine.platform];
  const file = pinnedGtfsPath(engine, options.home);
  if (verified.has(`${file}\n${build.sha256}`)) return file;
  try {
    if (sha256(await readFile(file)) === build.sha256) {
      verified.add(`${file}\n${build.sha256}`);
      return file;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const url = `${options.release ?? PINNED_GTFS_RELEASE}/${build.asset}`;
  const fail = (reason: string, cause?: unknown) =>
    new Error(`Downloading gtfs ${PINNED_GTFS_VERSION} from ${url} failed: ${reason}. ${OPT_OUT}`, cause === undefined ? undefined : { cause });
  let compressed: Buffer;
  try {
    const response = await (options.fetch ?? fetch)(url, { redirect: "follow" });
    if (!response.ok) throw fail(`HTTP ${response.status}`);
    compressed = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Downloading gtfs")) throw error;
    // Node's fetch rejects with "fetch failed" and keeps the reason (ENOTFOUND, ECONNREFUSED, …) in its cause.
    const cause = (error as { cause?: { code?: unknown; message?: unknown } } | undefined)?.cause;
    const detail = [cause?.code, cause?.message].filter((part): part is string => typeof part === "string" && part !== "");
    const message = error instanceof Error ? error.message : String(error);
    throw fail(detail.length && !detail.every(part => message.includes(part)) ? `${message} (${detail.join(": ")})` : message, error);
  }
  const mismatch = () =>
    new Error(
      `The gtfs ${PINNED_GTFS_VERSION} download from ${url} does not match the SHA-256 gtfs-tools pins for ${engine.platform}, so it was not saved or loaded. ${OPT_OUT}`,
    );
  if (sha256(compressed) !== build.gzSha256) throw mismatch();
  let data: Buffer;
  try {
    data = gunzipSync(compressed);
  } catch {
    throw mismatch();
  }
  if (sha256(data) !== build.sha256) throw mismatch();

  // Write beside the target and rename, so another gtfs-tools process never sees a partial file.
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o644 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  verified.add(`${file}\n${build.sha256}`);
  return file;
};

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

// The DuckDB CLI arguments that load the pinned file. -unsigned (DuckDB does not sign it) turns off the signature
// check of every extension in the process, so that process must never download one: autoinstall is off, and the
// default repository of an INSTALL without FROM (such as the dashboard's INSTALL spatial when LOAD spatial finds
// none) is a directory that does not exist, so it fails without a request. LOAD by path never installs the file,
// so a gtfs installed earlier from the community repository stays as it is. The import only loads spatial. SQL
// that names a repository (INSTALL ... FROM, UPDATE EXTENSIONS) can still download, without a signature check.
// The directory sits beside the pinned file, in the user's own home, never in a shared temporary directory where
// another user could create it.
export const PINNED_NO_REPOSITORY = "no-extension-repository";
export const pinnedGtfsStartupArgs = (file: string) => [
  "-unsigned",
  "-cmd",
  "SET autoinstall_known_extensions = false",
  "-cmd",
  `SET custom_extension_repository = ${sqlString(path.join(path.dirname(file), PINNED_NO_REPOSITORY))}`,
  "-cmd",
  `LOAD ${sqlString(file)}`,
];

// DuckDB's error when an extension is not installed: `Extension ".../spatial.duckdb_extension" not found.`
const NOT_INSTALLED = /spatial\.duckdb_extension"? not found|Install it first/i;

// Run before the first process that loads the pinned file, with `run` executing SQL in a DuckDB process without
// -unsigned: LOAD spatial checks the installed spatial's signature; only when none is installed does INSTALL download
// it (a signed INSTALL refuses a file that fails the check and writes nothing), so a spatial installed from another
// repository is used as it is. The -unsigned processes then only load a spatial DuckDB has checked.
export const checkPinnedGtfsDependencies = async (run: (sql: string) => Promise<unknown>) => {
  try {
    try {
      await run("LOAD spatial;");
    } catch (error) {
      if (!NOT_INSTALLED.test(error instanceof Error ? error.message : String(error))) throw error;
      await run("INSTALL spatial; LOAD spatial;");
    }
  } catch (error) {
    // DuckDB's own advice to start the shell with -unsigned is the opposite of what is safe here.
    const reason = (error instanceof Error ? error.message : String(error))
      .split("\n")
      .filter((line) => !/-unsigned/.test(line))
      .join("\n")
      .trim();
    throw new Error(
      `gtfs-tools loads its pinned gtfs ${PINNED_GTFS_VERSION} build with duckdb -unsigned, which turns off DuckDB's signature check, so it first loads spatial in a DuckDB process that checks it (installing it if it is missing), and that failed: ${reason}. Nothing was loaded unchecked. If the installed spatial fails DuckDB's signature check, reinstall it with duckdb -c "FORCE INSTALL spatial" (never load it with -unsigned); if the download failed, check the network and duckdb -c "INSTALL spatial" (DuckDB v2.0.0).`,
      { cause: error },
    );
  }
};
