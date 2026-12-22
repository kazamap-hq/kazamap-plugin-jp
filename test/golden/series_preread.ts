// Golden test for the server pre-read. Does not touch the DB (only DuckDB).
//
// The same zip is pre-read
// - on the server: in a child process of the api (RunSeriesPrereadInChild; native DuckDB, no counting, with an extraction size limit)
// - on the screen: the same way as the web UI's pre-read (shared preread_task.ts and preread_facts.ts, with the same settings as the web UI's Worker) with DuckDB-WASM (@duckdb/duckdb-wasm in
//   the web UI's node_modules and the spatial extension in webui/public/duckdb-extensions; the same files and SQL as the web UI's ImportPreview)
// and the test checks that the inputs for grouping (SeriesFile) and the grouping (GroupImportSeries) come out the same (this runs the on-screen pre-read in node too).
// It also checks the extraction size limit (a large KML inside a KMZ), a single file that is not a zip, and a path pointing outside the zip.
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/series_preread.ts
//   (uses the pack's character encodings (Shift_JIS), so run it through run.sh. Needs webui/public/duckdb-extensions = bin/fetch_duckdb_extensions.mjs)

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Inflate, unzipSync, zipSync, type Zippable } from "../../../../api/test/golden/deps/fflate"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "series_preread.golden.json")
const FIXTURES = path.join(HERE, "../../../../api/test/golden/fixtures/ingest")
const WEBUI = path.resolve(HERE, "../../../../webui")
const EXTENSIONS = path.join(WEBUI, "public", "duckdb-extensions")

const { PreviewEncodings } = await import("../../../../shared/ingest/encoding")
const {
    DescribedColumnOf, PREREAD_FORMATS, PrereadCoreOf, PrereadCsvDescribeSql, PrereadHeaderOnlyShapefile, PrereadSeriesFileOf, PrereadShapefileDescribeSql, PrereadTaskOf,
} = await import("../../../../shared/ingest/preread_facts")
const { RunPrereadTask } = await import("../../../../shared/ingest/preread_task")
const { GroupImportSeries } = await import("../../../../shared/ingest/series")
const { ClassifyZipInputs, ReadZipDirectoryAt, ZipEntryDataStart } = await import("../../../../shared/ingest/zip")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { RunSeriesPrereadInChild } = await import("@src/manager/ingest/child")
const { IngestError } = await import("@src/manager/ingest/error")
type PrereadDescriber = import("../../../../shared/ingest/preread_facts").PrereadDescriber
type PrereadCore = import("../../../../shared/ingest/preread_facts").PrereadCore
type SeriesFile = import("../../../../shared/ingest/series").SeriesFile
type ZipInput = import("../../../../shared/ingest/zip").ZipInput
type ImportTableFormat = import("../../../../shared/types/import").ImportTableFormat

if (!existsSync(path.join(EXTENSIONS, "v1.5.4", "wasm_eh", "spatial.duckdb_extension.wasm"))) {
    console.error("[GOLDEN]", `webui の DuckDB-WASM の拡張がありません（${EXTENSIONS}）。node bin/fetch_duckdb_extensions.mjs を流してください`)
    process.exit(1)
}

const result: Record<string, unknown> = {}
const work = mkdtempSync(path.join(tmpdir(), "golden-series-preread-"))
const enc = new TextEncoder()

// ------------------------------------------------------------------ build the input zips

/** Builds a Shapefile with a .prj by writing it out with DuckDB (EPSG:6677, UTF-8; same as golden preread). */
const madeShapefile = async (dir: string, extra: boolean) => {
    mkdirSync(dir)
    const { instance, connection } = await OpenIngestDuckDB({ allowedDirectories: [work] })
    try {
        const cols = extra ? ", '070'::VARCHAR AS tel" : ""
        await connection.run(`COPY (SELECT 1::INTEGER AS id, '避難所'::VARCHAR AS name${cols}, ST_Point(-5000, -35000) AS geom UNION ALL SELECT 2, '公園'${extra ? ", '080'" : ""}, ST_Point(-4000, -36000))
            TO '${path.join(dir, "s.shp")}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:6677', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
    return Object.fromEntries(readdirSync(dir).map(f => [f, new Uint8Array(readFileSync(path.join(dir, f)))]))
}
const made2024 = await madeShapefile(path.join(work, "made2024"), false)
const made2025 = await madeShapefile(path.join(work, "made2025"), false)
const madeOther = await madeShapefile(path.join(work, "made_other"), true)
const tokyo = unzipSync(new Uint8Array(readFileSync(path.join(FIXTURES, "tokyo_9kei_sjis_noprj.zip"))))
const sjis = new Uint8Array(readFileSync(path.join(FIXTURES, "tokyo_9kei_sjis.csv")))
/** Half-width katakana only in Shift_JIS (it can also be read as EUC-JP kanji, so the encoding is not decided = doubtful). */
const kana = new Uint8Array([...enc.encode("name,code\n"), 0xb1, 0xb2, 0xb3, 0xb4, ...enc.encode(",1\n"), 0xb6, 0xb7, 0xb8, ...enc.encode(",2\n")])
const feature = (x: number, y: number, name: string) => ({ type: "Feature", properties: { name, n: 1 }, geometry: { type: "Point", coordinates: [x, y] } })
const geojson = (features: unknown[], crs?: string) => enc.encode(JSON.stringify({ type: "FeatureCollection", ...(crs ? { crs: { type: "name", properties: { name: crs } } } : {}), features }))
const kml = (name: string) => enc.encode(`<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>${name}</name>`
    + "<ExtendedData><Data name=\"kind\"><value>a</value></Data></ExtendedData><Point><coordinates>139.7,35.6</coordinates></Point></Placemark></Document></kml>")

const shops = (extra: boolean) => enc.encode(`id,name,lon,lat${extra ? ",phone" : ""}\n1,a,139.70,35.60${extra ? ",03" : ""}\n2,b,139.71,35.61${extra ? ",04" : ""}\n`)
const files: Zippable = {
    // CSVs that group by rule or by name (the two shops_2024 files also have the same content; 2025 has different columns)
    "shops_2024_01.csv": shops(false),
    "shops_2024_02.csv": [shops(false), { level: 0 }],
    "shops_2025_01.csv": shops(true),
    "other.csv": enc.encode("code;value\nA;1\nB;2\n"),
    "data/table.tsv": enc.encode("k\tv\nx\t1\n"),
    // Encoding: Shift_JIS (decided) and half-width katakana only (not decided)
    "sjis/tokyo_points.csv": sjis,
    "kana.csv": kana,
    // Shapefile: with .prj (2024 and 2025 differ only in the directory and have the same name and content; other has different columns); Shift_JIS without .prj
    ...Object.fromEntries(Object.entries(made2024).map(([f, b]) => [`2024/${f}`, b])),
    ...Object.fromEntries(Object.entries(made2025).map(([f, b]) => [`2025/${f}`, [b, { level: 0 }]])),
    ...Object.fromEntries(Object.entries(madeOther).map(([f, b]) => [`other/${f}`, b])),
    ...Object.fromEntries(Object.entries(tokyo).map(([f, b]) => [`noprj/${f}`, b])),
    // A broken Shapefile (unreadable = failed)
    "broken/bad.shp": enc.encode("not a shapefile at all"),
    "broken/bad.dbf": enc.encode("x"),
    // GeoJSON: with crs (6677) and without crs (4326)
    "geo/p6677.geojson": geojson([feature(-5000, -35000, "a")], "urn:ogc:def:crs:EPSG::6677"),
    "geo/p4326.geojson": geojson([feature(139.7, 35.6, "b")]),
    // KMZ (doc.kml inside)
    "places.kmz": zipSync({ "doc.kml": kml("p") }),
    // A .txt that is not a table (not GIS) and a format the pre-read does not read (xlsx)
    "readme.txt": enc.encode("This archive contains sample data.\nSee the website for details.\n"),
    "book.xlsx": new Uint8Array(readFileSync(path.join(FIXTURES, "tokyo_kami.xlsx"))),
    // A path pointing outside the zip (dropped from the list = not read)
    "../../evil.csv": enc.encode("a,b\n1,2\n"),
}
const zipPath = path.join(work, "input.zip")
writeFileSync(zipPath, zipSync(files))

// ------------------------------------------------------------------ on-screen pre-read (DuckDB-WASM)

/** Serves webui/public/duckdb-extensions from another process (the node build of DuckDB-WASM fetches extensions with synchronous HTTP, so it cannot be served from the same process). */
const startExtensionServer = async () => {
    const script = `
        const http = require("http"), fs = require("fs"), path = require("path")
        const root = ${JSON.stringify(EXTENSIONS)}
        const server = http.createServer((req, res) => {
            const p = path.join(root, decodeURIComponent((req.url || "").split("?")[0]))
            if (!p.startsWith(root + path.sep) || !fs.existsSync(p)) { res.statusCode = 404; res.end(); return }
            res.setHeader("content-type", "application/wasm")
            fs.createReadStream(p).pipe(res)
        }).listen(0, "127.0.0.1", () => console.log(server.address().port))`
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] })
    const port = await new Promise<number>((resolve, reject) => {
        child.stdout.once("data", d => resolve(Number(String(d).trim())))
        child.once("exit", code => reject(new Error(`extension server exited: ${code}`)))
    })
    return { port, stop: () => child.kill() }
}

const requireWebui = createRequire(path.join(WEBUI, "package.json"))
const wasmDist = path.dirname(requireWebui.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"))
const duckdbWasm = requireWebui("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs")

/** CSV_LINE_OPTIONS of the web UI's preview.ts (TEXT_HEAD_BYTES 8MB x 2; the pre-read head is 1MB, so the result does not change). */
const WEBUI_CSV_LINE_OPTIONS = [`max_line_size = ${16 * 1024 * 1024}`, `buffer_size = ${16 * 1024 * 1024}`]

const webuiPreread = async (zipBytes: Uint8Array): Promise<{ inputs: unknown[], files: SeriesFile[] }> => {
    // The node runtime of DuckDB-WASM prints ENOENT and "FAIL WITH" whenever a file GDAL only probes for (x.PRJ etc.) is missing, so silence only those
    const { log, error } = console
    const probe = (a: unknown) => (typeof a === "string" && a.startsWith("FAIL WITH")) || (a as { code?: string } | null)?.code === "ENOENT"
    console.log = (...args: unknown[]) => { if (!probe(args[0])) { log(...args) } }
    console.error = (...args: unknown[]) => { if (!probe(args[0])) { error(...args) } }
    const ext = await startExtensionServer()
    const db = await duckdbWasm.createDuckDB(
        { mvp: { mainModule: path.join(wasmDist, "duckdb-mvp.wasm"), mainWorker: "" }, eh: { mainModule: path.join(wasmDist, "duckdb-eh.wasm"), mainWorker: "" } },
        new duckdbWasm.VoidLogger(), duckdbWasm.NODE_RUNTIME)
    try {
        await db.instantiate()
        const conn = db.connect()
        conn.query(`SET custom_extension_repository = 'http://127.0.0.1:${ext.port}'`)
        conn.query("INSTALL spatial; LOAD spatial;")
        const rows = (sql: string) => conn.query(sql).toArray().map((r: { toJSON: () => Record<string, unknown> }) => r.toJSON())
        const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
        let seq = 0
        // Same as the web UI's ImportPreview.shapefileSchema and csvColumns (register, then DESCRIBE; null on failure)
        const describer: PrereadDescriber = {
            shapefileSchema: async (shpHeader, dbfHeader, prj, encoding) => {
                const dir = `pre${++seq}`
                const registered: string[] = []
                try {
                    const { files: parts, renames } = PrereadHeaderOnlyShapefile(shpHeader, dbfHeader, prj, encoding)
                    for (const f of parts) { db.registerFileBuffer(`${dir}/x.${f.ext}`, f.data); registered.push(`${dir}/x.${f.ext}`) }
                    const columns = rows(PrereadShapefileDescribeSql(lit(`${dir}/x.shp`), renames))
                        .map(r => DescribedColumnOf({ column_name: String(r.column_name), column_type: String(r.column_type) }))
                    return { srid: columns.find(c => c.geometry)?.srid ?? null, columns }
                } catch {
                    return null
                } finally {
                    registered.forEach(f => db.dropFile(f))
                }
            },
            csvColumns: async (text, format) => {
                const name = `pre${++seq}.${format === "tsv" ? "tsv" : "csv"}`
                try {
                    db.registerFileBuffer(name, text)
                    return rows(PrereadCsvDescribeSql(lit(name), format, WEBUI_CSV_LINE_OPTIONS))
                        .map(r => DescribedColumnOf({ column_name: String(r.column_name), column_type: String(r.column_type) }))
                } catch {
                    return null
                } finally {
                    db.dropFile(name)
                }
            },
        }
        // The first step of the web UI's PrereadFile (the Worker's reading has the same settings as preread.worker.ts = counts rows too, no size limit)
        const readAt = async (position: number, length: number) => zipBytes.subarray(position, position + length)
        const entries = (await ReadZipDirectoryAt(readAt, zipBytes.length)).flatMap(e => e.path === null ? [] : [{ ...e, path: e.path }])
        const byPath = new Map(entries.map(e => [e.path, e]))
        const entryOf = async (p: string | undefined) => {
            const e = p ? byPath.get(p) : undefined
            return e ? { start: await ZipEntryDataStart(readAt, e), compressedSize: e.compressedSize, size: e.size, method: e.method } : null
        }
        const options = {
            inflate: (onChunk: (c: Uint8Array) => void) => {
                const inflate = new Inflate(chunk => onChunk(chunk))
                return { push: (data: Uint8Array, final: boolean) => inflate.push(data, final) }
            },
            unzipKml: (kmz: Uint8Array, filter: (name: string, size: number) => boolean) => unzipSync(kmz, { filter: f => filter(f.name, f.originalSize) }),
        }
        const inputs: (ZipInput & { status: string, facts: PrereadCore | null })[] = []
        for (const i of ClassifyZipInputs(entries.map(e => e.path))) {
            if (i.kind !== "data" || !i.format || !PREREAD_FORMATS.includes(i.format as ImportTableFormat)) { inputs.push({ ...i, status: "done", facts: null }); continue }
            try {
                const task = await PrereadTaskOf(i, true, entryOf, [...new Set(PreviewEncodings())])
                const read = await RunPrereadTask({ readAt, size: zipBytes.length }, task, options)
                const core = await PrereadCoreOf(i, read, describer)
                if (!core) { inputs.push({ ...i, kind: "not_gis", format: null, status: "done", facts: null }); continue }
                inputs.push({ ...i, status: core.core.problem ? "failed" : "done", facts: core.core })
            } catch {
                inputs.push({ ...i, status: "failed", facts: null })
            }
        }
        // seriesFilesOf in steps.ts (data inputs; only those that could be read have contents)
        const files = inputs.filter(i => i.kind === "data").map(i => PrereadSeriesFileOf(i.input, i.format ?? "", i.status === "done" ? i.facts : null))
        return { inputs: inputs.map(i => ({ input: i.input, kind: i.kind, format: i.format, status: i.status })), files }
    } finally {
        await db.terminate?.()
        ext.stop()
        console.log = log
        console.error = error
    }
}

// ------------------------------------------------------------------ server pre-read (child process)

const serverPreread = async (sourcePath: string, filename: string, format: ImportTableFormat | null, maxExtractBytes = 100 * 1024 * 1024) => {
    const workDir = mkdtempSync(path.join(work, "server-"))
    const progress: string[] = []
    try {
        const r = await RunSeriesPrereadInChild({ type: "series_preread", sourcePath, filename, format, workDir, maxExtractBytes }, new AbortController().signal,
            p => progress.push(`${p.done}/${p.total}`), 120_000)
        // What is left in the working directory (files passed to DuckDB are removed; duckdb_tmp is DuckDB's temporary directory)
        const left = readdirSync(workDir).filter(f => f !== "duckdb_tmp")
        return { ...r, progress, left }
    } finally {
        rmSync(workDir, { recursive: true, force: true })
    }
}

const server = await serverPreread(zipPath, "input.zip", null)
const webui = await webuiPreread(new Uint8Array(readFileSync(zipPath)))

const RULES = { version: 1 as const, groups: [{ match: "shops_*.csv", series: "shops" }, { match: "other.csv", series: null }] }
const grouping = (f: SeriesFile[]) => ({
    auto: GroupImportSeries(f).groups,
    rules: GroupImportSeries(f, { rules: RULES }).groups,
    merge_srid: GroupImportSeries(f, { mergeSrid: true }).groups,
})

result.server = {
    inputs: server.inputs.map(i => ({ input: i.input, kind: i.kind, format: i.format, status: i.status, error: i.error ? "(error)" : null })),
    files: server.files,
    progress: server.progress,
    left_in_work_dir: server.left,
}
result.webui_inputs = webui.inputs
result.same_files = JSON.stringify(server.files) === JSON.stringify(webui.files)
if (!result.same_files) { result.webui_files = webui.files }
result.grouping = grouping(server.files)
result.same_grouping = JSON.stringify(result.grouping) === JSON.stringify(grouping(webui.files))

// ------------------------------------------------------------------ extraction size limit and a single file that is not a zip

// A large KML inside a KMZ (30MB of blanks; tens of KB compressed): over the 1MB limit (the file is small, so UnzipLimit is the configured value) gives archive_too_large
const bombPath = path.join(work, "bomb.zip")
writeFileSync(bombPath, zipSync({ "big.kmz": zipSync({ "doc.kml": new Uint8Array(30 * 1024 * 1024).fill(0x20) }) }))
result.kmz_bomb = await serverPreread(bombPath, "bomb.zip", null, 1024 * 1024).then(() => "read", e => e instanceof IngestError ? e.reason : String(e))
// Reading the same zip with a 100MB limit succeeds (the KML has no content, so no geometry and no columns)
result.kmz_bomb_large_limit = await serverPreread(bombPath, "bomb.zip", null).then(r => r.files, e => e instanceof IngestError ? e.reason : String(e))

// A single CSV that is not a zip (Shift_JIS)
const csvPath = path.join(work, "tokyo.csv")
writeFileSync(csvPath, sjis)
result.single_csv = await serverPreread(csvPath, "tokyo.csv", "csv").then(r => ({ inputs: r.inputs.map(i => ({ input: i.input, status: i.status, encoding: i.core?.encoding?.encoding ?? null })), files: r.files }))
// Not a zip and no format
result.single_without_format = await serverPreread(csvPath, "tokyo.csv", null).then(() => "read", e => e instanceof IngestError ? e.reason : String(e))
// Not a zip (a broken zip)
const brokenZip = path.join(work, "broken.zip")
writeFileSync(brokenZip, enc.encode("PK not really"))
result.broken_zip = await serverPreread(brokenZip, "broken.zip", null).then(() => "read", e => e instanceof IngestError ? e.reason : String(e))

// A zip that lies about the compressed size in its listing (it used to keep reading an empty byte string and use up the heap)
// Server: a zip whose a.csv listing size is 0xFFFFFFFE. Only a.csv is failed; b.csv can be read
const lying = zipSync({ "a.csv": enc.encode("x,y\n1,2\n"), "b.csv": enc.encode("x,y\n3,4\n") }, { level: 0 })
for (let p = 0; p + 46 <= lying.length; p++) {
    const v = new DataView(lying.buffer, lying.byteOffset + p)
    if (v.getUint32(0, true) === 0x02014b50 && new TextDecoder().decode(lying.subarray(p + 46, p + 46 + v.getUint16(28, true))) === "a.csv") { v.setUint32(20, 0xfffffffe, true) }
}
const lyingPath = path.join(work, "lying.zip")
writeFileSync(lyingPath, lying)
result.lying_size_server = await serverPreread(lyingPath, "lying.zip", null)
    .then(r => r.inputs.map(i => ({ input: i.input, status: i.status, error: i.error?.startsWith("zip entry runs past the end of the file") ? "runs past the end" : i.error })))
// Reading (preread_task.ts; the web UI's Worker is the same): an entry that says 2^50 bytes with ZIP64 stops even when passed without the listing check
const shortBytes = enc.encode("x,y\n1,2\n")
result.lying_size_stream = await RunPrereadTask(
    { size: shortBytes.length, readAt: async (p: number, n: number) => shortBytes.subarray(Math.min(p, shortBytes.length), Math.min(p + n, shortBytes.length)) },
    { kind: "text", entry: { start: 0, compressedSize: 2 ** 50, size: 8, method: 0 }, encodings: ["utf-8"] },
    { inflate: () => ({ push: () => undefined }), unzipKml: () => ({}), count: false, budget: { remaining: 1e9 } },
).then(() => "read", e => `${(e as Error).constructor.name}: ${(e as Error).message}`)

// DuckDB cannot open (here an unreadable value is passed as memory_limit): the whole pre-read stops with read_failed instead of becoming a per-input "unreadable"
{
    const workDir = mkdtempSync(path.join(work, "server-"))
    result.duckdb_open_failed = await RunSeriesPrereadInChild({ type: "series_preread", sourcePath: zipPath, filename: "input.zip", format: null, workDir, maxExtractBytes: 100 * 1024 * 1024, memoryLimit: "not a size" },
        new AbortController().signal, () => undefined, 120_000)
        .then(() => "read", e => e instanceof IngestError ? `${e.reason}: ${e.message.startsWith("DuckDB could not be opened") ? "DuckDB could not be opened" : e.message}` : String(e))
    rmSync(workDir, { recursive: true, force: true })
}

rmSync(work, { recursive: true, force: true })
compareGolden(GOLDEN_PATH, result)
