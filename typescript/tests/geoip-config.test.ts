/**
 * Mirrors python/tests/test_geoip_config.py: which GeoIP source is active,
 * and when its database is refreshed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";

const DEFAULT = "GeoIP AIO by daijro";
const DEPRECATED = "MaxMind GeoLite2";
const DAY_MS = 24 * 60 * 60 * 1000;

let tmp: string;
let g: typeof import("../src/geolocation.js");
let w: typeof import("../src/warnings.js");

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "camoufox-geoip-"));
	vi.resetModules();
	// INSTALL_DIR is computed at import time
	vi.doMock("../src/paths.js", async (importOriginal) => ({
		...(await importOriginal<typeof import("../src/paths.js")>()),
		INSTALL_DIR: tmp,
	}));
	g = await import("../src/geolocation.js");
	w = await import("../src/warnings.js");
});

afterEach(() => {
	vi.doUnmock("../src/paths.js");
	fs.rmSync(tmp, { recursive: true, force: true });
});

function saved(fields: Record<string, unknown>) {
	fs.mkdirSync(g.GEOIP_DIR, { recursive: true });
	fs.writeFileSync(g.GEOIP_CONFIG, stringifyYaml(fields));
}

it("defaults to AIO", () => {
	expect(g.loadGeoipConfig().name).toBe(DEFAULT);
});

it("moves an implicit deprecated source to the default", () => {
	// What every cache written before the default changed holds
	saved({ name: DEPRECATED });
	expect(g.loadGeoipConfig().name).toBe(DEFAULT);
});

it("keeps an explicit deprecated source", () => {
	saved({ name: DEPRECATED, explicit: true });
	expect(g.loadGeoipConfig().name).toBe(DEPRECATED);
});

it("moves an implicit source missing from repos.yml to the default", () => {
	saved({ name: "Gone" });
	const config = g.loadGeoipConfig();
	expect(config.name).toBe(DEFAULT);
	expect(config).toHaveProperty("urls");
	expect(config).toHaveProperty("paths");
});

it("raises, naming it, for an explicit source missing from repos.yml", () => {
	saved({ name: "Gone", explicit: true });
	expect(() => g.loadGeoipConfig()).toThrow(
		/'Gone' not found. Available: \[.*GeoIP AIO by daijro/,
	);
});

it("the CLI reports an explicit source missing from repos.yml", async () => {
	saved({ name: "Gone", explicit: true });
	const savedArgv = process.argv;
	let output = "";
	const write = vi
		.spyOn(process.stdout, "write")
		.mockImplementation((chunk) => {
			output += String(chunk);
			return true;
		});
	try {
		for (const command of ["version", "list"]) {
			vi.resetModules();
			process.argv = ["node", "camoufox", command];
			await import("../src/__main__.js");
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	} finally {
		write.mockRestore();
		process.argv = savedArgv;
	}
	expect(process.exitCode ?? 0).toBe(0);
	expect(output.match(/'Gone' not found/g)).toHaveLength(2);
});

it("records an explicit choice", () => {
	const config = g.getGeoipConfigByName(DEPRECATED);
	g.saveGeoipConfig(config, true);
	expect(g.loadGeoipConfig().name).toBe(DEPRECATED);
	g.saveGeoipConfig(config);
	expect(g.loadGeoipConfig().name).toBe(DEFAULT);
});

it("keeps an explicit choice through a refresh", async () => {
	// `camoufox fetch` and the weekly refresh download without naming a source
	saved({ name: DEPRECATED, explicit: true });
	vi.doMock("../src/pkgman.js", async (importOriginal) => ({
		...(await importOriginal<typeof import("../src/pkgman.js")>()),
		webdl: async () => Buffer.from("x"),
	}));
	try {
		await g.downloadMmdb();
	} finally {
		vi.doUnmock("../src/pkgman.js");
	}
	expect(g.loadGeoipConfig().name).toBe(DEPRECATED);
	// The stubbed download, not a real one
	expect(fs.readFileSync(g.getMmdbPath("ipv4"), "utf-8")).toBe("x");
});

it("unpacks the archive beside the database, not in os.tmpdir()", async () => {
	// Renaming out of a tmpfs /tmp into the cache fails with EXDEV, which made
	// `camoufox fetch` fail on the default (zipped) source.
	let unpackedIn = "";
	vi.doMock("../src/pkgman.js", async (importOriginal) => ({
		...(await importOriginal<typeof import("../src/pkgman.js")>()),
		webdl: async () => Buffer.from("zip"),
		unzip: (_buffer: Buffer, dir: string) => {
			unpackedIn = dir;
			fs.writeFileSync(path.join(dir, "geoip.mmdb"), "db");
		},
	}));
	try {
		await g.downloadMmdb();
	} finally {
		vi.doUnmock("../src/pkgman.js");
	}
	expect(path.relative(g.GEOIP_DIR, unpackedIn).startsWith("..")).toBe(false);
	expect(fs.readFileSync(g.getMmdbPath("ipv4"), "utf-8")).toBe("db");
	expect(fs.existsSync(unpackedIn)).toBe(false);
});

it("warns on a deprecated source", async () => {
	const { warnings } = await w.recordWarnings(() => {
		g.warnIfDeprecated(g.getGeoipConfigByName(DEPRECATED));
		g.warnIfDeprecated(g.getGeoipConfigByName(DEFAULT));
	});
	expect(warnings.map((x) => x.category)).toEqual(["FutureWarning"]);
	expect(warnings[0].message).toContain(DEFAULT);
});

it.each([
	[0.5, 400, false], // checked today: wait, even for an old build
	[2, 3, false], // this week's build
	[2, 9, true], // a release has been missed
	[40, 3, false], // an old file holding a new build is not stale
	[2, null, true], // unreadable database
])("checked %s days ago, built %s days ago: stale=%s", async (checked, built, stale) => {
	const config = g.loadGeoipConfig();
	const mmdb = g.getMmdbPath("ipv4", config);
	fs.mkdirSync(path.dirname(mmdb), { recursive: true });
	fs.writeFileSync(mmdb, "");
	const stamp = new Date(Date.now() - checked * DAY_MS);
	fs.utimesSync(mmdb, stamp, stamp);
	g.geoipDeps.openDatabase = async () => {
		if (built === null) throw new Error("unreadable");
		return {
			get: () => null,
			metadata: { buildEpoch: new Date(Date.now() - built * DAY_MS) },
		};
	};
	expect(await g.needsUpdate(config)).toBe(stale);
});

it("needs an update when the database is missing", async () => {
	expect(await g.needsUpdate()).toBe(true);
});

const IP = "203.0.113.7";

/** A database built 9 days ago and last checked 2 days ago, placing every address in Prague. */
function staleDatabase(geolocation: typeof g) {
	const mmdb = geolocation.getMmdbPath("ipv4");
	fs.mkdirSync(path.dirname(mmdb), { recursive: true });
	fs.writeFileSync(mmdb, "");
	const stamp = new Date(Date.now() - 2 * DAY_MS);
	fs.utimesSync(mmdb, stamp, stamp);
	geolocation.geoipDeps.openDatabase = async () => ({
		get: () => ({
			country: { iso_code: "CZ" },
			location: {
				longitude: 14.42,
				latitude: 50.09,
				time_zone: "Europe/Prague",
			},
		}),
		metadata: { buildEpoch: new Date(Date.now() - 9 * DAY_MS) },
	});
}

it("keeps the database when a refresh fails, and waits a day to retry", async () => {
	staleDatabase(g);
	let tried = 0;
	g.geoipDeps.downloadMmdb = async () => {
		tried++;
		throw new Error("source unreachable");
	};
	const { result, error, warnings } = await w.recordWarnings(() =>
		g.getGeolocation(IP),
	);
	expect(error).toBeUndefined();
	expect(result?.timezone).toBe("Europe/Prague");
	expect(warnings.map((x) => x.message).join("\n")).toContain(
		"source unreachable",
	);
	expect((await g.getGeolocation(IP)).timezone).toBe("Europe/Prague");
	expect(tried).toBe(1);
});

it("does not download into a cache it cannot write", async () => {
	vi.doMock("node:fs", async (importOriginal) => {
		const real = await importOriginal<typeof import("node:fs")>();
		const utimesSync = () => {
			throw Object.assign(new Error("EACCES: permission denied, utime"), {
				code: "EACCES",
			});
		};
		return { ...real, default: { ...real, utimesSync }, utimesSync };
	});
	vi.resetModules();
	try {
		const readOnly = await import("../src/geolocation.js");
		const recorder = await import("../src/warnings.js");
		staleDatabase(readOnly);
		readOnly.geoipDeps.downloadMmdb = async () => {
			throw new Error("downloaded into a read-only cache");
		};
		const { result, error, warnings } = await recorder.recordWarnings(() =>
			readOnly.getGeolocation(IP),
		);
		expect(error).toBeUndefined();
		expect(result?.timezone).toBe("Europe/Prague");
		expect(warnings.map((x) => x.message).join("\n")).toMatch(
			/permission denied/i,
		);
	} finally {
		vi.doUnmock("node:fs");
	}
});

it("fails when there is no database and the download fails", async () => {
	g.geoipDeps.downloadMmdb = async () => {
		throw new Error("source unreachable");
	};
	await expect(g.getGeolocation(IP)).rejects.toThrow("source unreachable");
});

it("opens a database with the installed maxmind", async () => {
	// Every other test fakes openDatabase, so this is the one that constructs
	// maxmind's Reader as imported. The database is empty: the data section
	// separator, then the metadata marker and the three fields Reader needs.
	const str = (s: string) => Buffer.from([0x40 | s.length, ...Buffer.from(s)]);
	const mmdb = path.join(tmp, "empty.mmdb");
	fs.writeFileSync(
		mmdb,
		Buffer.concat([
			Buffer.alloc(16),
			Buffer.from("abcdef4d61784d696e642e636f6d", "hex"),
			Buffer.from([0xe3]),
			str("record_size"),
			Buffer.from([0xa1, 24]),
			str("ip_version"),
			Buffer.from([0xa1, 4]),
			str("node_count"),
			Buffer.from([0xc0]),
		]),
	);
	const reader = await g.geoipDeps.openDatabase(mmdb);
	expect(reader.get("1.2.3.4")).toBeNull();
});
