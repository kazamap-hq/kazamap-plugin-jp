// Golden test for the import pre-read. Does not touch the DB (only DuckDB).
//
// - shared/ingest/zip.ts: how zip contents are sorted (ClassifyZipInputs) and the entries an input needs (InputEntries)
// - shared/ingest/preread.ts: .shp and .dbf headers, first points and values, scoring and recommendation of encoding candidates, CSV rows and delimiters, the head and count of GeoJSON and KML
//   (things that count rows must give the same count even if chunk boundaries shift)
// - The columns and SRID of a header-only Shapefile (built the same way as the web UI's ImportPreview.shapefileSchema) opened with DuckDB match those of the full file
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/preread.ts

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { unzipSync } from "../../../../api/test/golden/deps/fflate"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "preread.golden.json")
const FIXTURES = path.join(HERE, "../../../../api/test/golden/fixtures/ingest")

const {
    BBoxOfPoints, DbfFieldNames, DbfRecordValues, DbfTextBytes, GeoJsonFeatureCounter, JudgeEncoding, KmlPlacemarkCounter, LineCounter, ParseDelimited,
    ReadDbfHeader, ReadGeoJsonHead, ReadKmlHead, ReadShpHeader, ScoreEncodings, ShpSamplePoints, SniffDelimiter, EpsgOfCrsName,
} = await import("../../../../shared/ingest/preread")
const { ClassifyZipInputs, InputEntries } = await import("../../../../shared/ingest/zip")
const { PreviewEncodings } = await import("../../../../shared/ingest/encoding")
const { DbfLdidEncoding, TranscodeDbf } = await import("../../../../shared/ingest/dbf")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")

const result: Record<string, unknown> = {}
const round = (v: number) => Math.round(v * 1e6) / 1e6
const roundBox = (b: number[] | null) => b?.map(round) ?? null

// ------------------------------------------------------------------ how zip contents are sorted

const SCENES: Record<string, string[]> = {
    // The scenes case (scenes_shp5.zip)
    shp5: [
        "2024/shelter.cpg", "2024/shelter.dbf", "2024/shelter.prj", "2024/shelter.shp", "2024/shelter.shx",
        "2025/shelter.cpg", "2025/shelter.dbf", "2025/shelter.prj", "2025/shelter.shp", "2025/shelter.shx",
        "jgd2000/road.cpg", "jgd2000/road.dbf", "jgd2000/road.prj", "jgd2000/road.shp", "jgd2000/road.shx",
        "school.cpg", "school.dbf", "school.prj", "school.shp", "school.shx",
        "noprj/park.dbf", "noprj/park.shp", "noprj/park.shx",
    ],
    // Administrative areas of National Land Numerical Information (Shapefile, GeoJSON, GML and metadata together)
    n03: [
        "N03-20260101.cpg", "N03-20260101.dbf", "N03-20260101.shp", "N03-20260101.shx", "N03-20260101_prefecture.xml",
        "KS-META-N03-20260101_prefecture.xml", "KS-META-N03-20260101.xml", "N03-20260101_prefecture.geojson",
        "N03-20260101_prefecture.cpg", "N03-20260101_prefecture.dbf", "N03-20260101_prefecture.shp", "N03-20260101_prefecture.shx",
        "N03-20260101_prefecture.prj", "N03-20260101.prj", "N03-20260101.xml", "N03-20260101.geojson",
    ],
    // Description .txt, .shp.xml, macOS companion files, formats that cannot be read inside a zip, and rasters
    mixed: [
        "__MACOSX/._a.shp", "a.shp", "a.dbf", "a.shx", "A.PRJ", "a.shp.xml", "readme.txt", "data/points.csv", "data/table.tsv",
        "layers.gpkg", "book.xlsx", "ortho.tif", "ortho.tfw", "photo.png", "photo.pgw", "icon.png", "doc.kml", "pack/inner.kmz",
    ],
    // CSV with a description .json (.json is not taken as GeoJSON)
    csv_with_json: ["shelters.csv", "datapackage.json", "meta.json"],
    // A GeoJSON zip (excluding .json files named as descriptions)
    geojson_zip: ["13101.json", "13102.json", "metadata.json"],
    // Shapefile and a description .json (.json is not taken as GeoJSON), and macOS companion files
    shp_with_json: ["roads.shp", "roads.dbf", "roads.shx", "datapackage.json", "notes.json", "__MACOSX/._roads.shp"],
    // FileGDB
    gdb: ["roads.gdb/a00000001.gdbtable", "roads.gdb/a00000001.gdbtablx", "roads.gdb/gdb", "other.txt"],
}
result.classify = Object.fromEntries(Object.entries(SCENES).map(([k, paths]) => [k, ClassifyZipInputs(paths)]))
result.input_entries = {
    shapefile_case: InputEntries("shapefile", SCENES.mixed, "a.shp"),
    gdb: InputEntries("filegdb", SCENES.gdb, "roads.gdb"),
    world_file: InputEntries("image_world_file", SCENES.mixed, "photo.png"),
    geotiff: InputEntries("geotiff", SCENES.mixed, "ortho.tif"),
    csv: InputEntries("csv", SCENES.mixed, "data/points.csv"),
    missing: InputEntries("csv", SCENES.mixed, "nothing.csv"),
}

// ------------------------------------------------------------------ Shapefile header (Shift_JIS from fixtures, no .prj)

const zip = unzipSync(new Uint8Array(readFileSync(path.join(FIXTURES, "tokyo_9kei_sjis_noprj.zip"))))
const shpBytes = zip["tokyo.shp"]
const dbfBytes = zip["tokyo.dbf"]
const shpHeader = ReadShpHeader(shpBytes)
const dbfHeader = ReadDbfHeader(dbfBytes)!
const values = DbfRecordValues(dbfBytes, dbfHeader, 200)
const encodings = PreviewEncodings()
const dbfScores = ScoreEncodings(DbfTextBytes(dbfHeader, values), encodings)
result.shapefile = {
    header: shpHeader && { ...shpHeader, bbox: roundBox(shpHeader.bbox) },
    // A .shp cut off midway (read up to the rows that could be read)
    points: ShpSamplePoints(shpBytes, 200).map(p => [round(p.x), round(p.y)]),
    points_truncated: ShpSamplePoints(shpBytes.subarray(0, 100 + 28 + 10), 200).length,
    dbf: { records: dbfHeader.records, ldid: dbfHeader.ldid, fields: dbfHeader.fields.map(f => ({ type: f.type, length: f.length, decimals: f.decimals, offset: f.offset })) },
    names: DbfFieldNames(dbfHeader, "shift_jis"),
    values: values.slice(0, 3).map(r => r.map(b => new TextDecoder("shift_jis").decode(b))),
    encodings,
    scores: dbfScores.map(s => ({ ...s, score: round(s.score) })),
    judged: JudgeEncoding(dbfScores)?.encoding,
    confident: JudgeEncoding(dbfScores)?.confident,
    ldid: DbfLdidEncoding(dbfBytes),
    // Even if LDID says Shift_JIS (0x13), UTF-8 content is UTF-8. Even when only the head is passed and cut in the middle of a multibyte character, it stays UTF-8 (pre-read)
    ldid_utf8_cut: (() => {
        const header = new Uint8Array(33 + 32)
        const v = new DataView(header.buffer)
        v.setUint32(4, 1, true); v.setUint16(8, 65, true); v.setUint16(10, 31, true)
        header[29] = 0x13
        header.set(new TextEncoder().encode("NAME"), 32); header[32 + 11] = 0x43; header[32 + 16] = 30
        header[64] = 0x0d
        const record = new Uint8Array(31).fill(0x20)
        record.set(new TextEncoder().encode("東京都千代田区"), 1)
        const all = new Uint8Array([...header, ...record])
        return { whole: DbfLdidEncoding(all), cut: DbfLdidEncoding(all.subarray(0, 65 + 1 + 4)) }
    })(),
    not_shp: ReadShpHeader(dbfBytes),
}

// ------------------------------------------------------------------ encoding scoring

const SAMPLE_TEXT = "東京都千代田区丸の内一丁目　避難所　ｶﾀｶﾅ　東京駅前広場"
const encode = (text: string, encoding: string): Uint8Array => {
    // TextEncoder only does UTF-8, so look up in reverse from the table (BMP characters only; for tests)
    if (encoding === "utf-8") { return new TextEncoder().encode(text) }
    const decoder = new TextDecoder(encoding)
    const table = new Map<string, number[]>()
    const tryBytes = (b: number[]) => { const s = decoder.decode(new Uint8Array(b)); if (s.length === 1 && s !== "�" && !table.has(s)) { table.set(s, b) } }
    for (let a = 0; a < 0x100; a++) { tryBytes([a]) }
    for (let a = 0x80; a < 0x100; a++) { for (let b = 0x40; b < 0x100; b++) { tryBytes([a, b]) } }
    return new Uint8Array([...text].flatMap(ch => table.get(ch) ?? [0x3f]))
}
const judge = (bytes: Uint8Array, candidates = ["utf-8", "shift_jis", "euc-jp", "windows-1252"]) => {
    const scores = ScoreEncodings(bytes, candidates)
    const j = JudgeEncoding(scores)
    return { encoding: j?.encoding, confident: j?.confident, scores: scores.map(s => `${s.encoding}:${round(s.score)}`) }
}
const utf8 = encode(SAMPLE_TEXT, "utf-8")
result.encodings = {
    utf8: judge(utf8),
    // UTF-8 even if a character is cut at the end
    utf8_cut: judge(utf8.subarray(0, utf8.length - 1)),
    sjis: judge(encode(SAMPLE_TEXT, "shift_jis")),
    eucjp: judge(encode(SAMPLE_TEXT, "euc-jp")),
    ascii: judge(new TextEncoder().encode("id,name\n1,abc\n")),
    latin: judge(encode("Café Zoë, Málaga, Ærø", "windows-1252")),
    // Shift_JIS of half-width katakana only can also be read as EUC-JP (do not assert; defer to confirmation)
    sjis_halfwidth_kana: judge(encode("ｶﾀｶﾅ ﾃﾞｰﾀ ﾄｳｷｮｳﾄ", "shift_jis")),
    // Even with close scores, if the first has no anomaly and every other candidate has an anomaly (unreadable or suspicious characters), it is decided
    sjis_short_1252_close: judge(encode("id,施設\n1,電話\n", "shift_jis")),
    // Readable both ways but giving different characters (EUC-JP kanji are only half-width katakana in Shift_JIS) is deferred to confirmation (half-width katakana do not count as anomalies)
    eucjp_short_kana_like: judge(encode("id,表示\n1,区分\n", "euc-jp")),
    // One candidate; the candidate's name cannot be read
    sjis_only: judge(encode(SAMPLE_TEXT, "shift_jis"), ["shift_jis"]),
    unknown_label: judge(encode(SAMPLE_TEXT, "shift_jis"), ["no-such-encoding", "shift_jis"]),
}

// ------------------------------------------------------------------ CSV and TSV

const csvText = "id,name,lon,lat\n1,\"東京, 駅\",139.767,35.681\n2,\"引用符の\"\"中\"\"\",139.70,35.69\r\n3,改行\"\"なし,139.1,35.1\n"
const counter = new LineCounter()
const csvBytes = new TextEncoder().encode(csvText)
for (let i = 0; i < csvBytes.length; i += 7) { counter.push(csvBytes.subarray(i, i + 7)) }
const noTrailing = new LineCounter()
noTrailing.push(new TextEncoder().encode("a\nb\nc"))
result.text = {
    lines: counter.count,
    lines_no_trailing_newline: noTrailing.count,
    rows: ParseDelimited(csvText, ",", 10),
    rows_max: ParseDelimited(csvText, ",", 2),
    sniff: {
        csv: SniffDelimiter(csvText),
        tsv: SniffDelimiter("a\tb\tc\n1\t2\t3\n"),
        semicolon: SniffDelimiter("a;b\n1;2\n"),
        // e-Stat style with a title row
        titled: SniffDelimiter("人口統計\nKEY_CODE,HTKSYORI,T001\n13101,0,100\n13102,0,200\n"),
        readme: SniffDelimiter("このデータは国土数値情報です。\n利用規約をお読みください。\n"),
        empty: SniffDelimiter(""),
    },
}

// ------------------------------------------------------------------ GeoJSON

const geojson = JSON.stringify({
    type: "FeatureCollection",
    name: "shelters",
    crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::6668" } },
    features: [
        { type: "Feature", properties: { name: "A {features: [", n: 1, ok: true }, geometry: { type: "Point", coordinates: [139.7, 35.6] } },
        { type: "Feature", properties: { name: "B \"q\"", n: "2", nested: { a: 1 } }, geometry: { type: "Point", coordinates: [139.8, 35.7] } },
        { type: "Feature", properties: { name: null }, geometry: { type: "MultiPoint", coordinates: [[139.9, 35.8]] } },
    ],
})
const gjBytes = new TextEncoder().encode(geojson)
const countChunks = (bytes: Uint8Array, size: number, make: () => { push: (c: Uint8Array) => void, count: number }) => {
    const c = make()
    for (let i = 0; i < bytes.length; i += size) { c.push(bytes.subarray(i, i + size)) }
    return c.count
}
result.geojson = {
    counts: [1, 3, 17, gjBytes.length].map(n => countChunks(gjBytes, n, () => new GeoJsonFeatureCounter())),
    head: ReadGeoJsonHead(geojson, 10),
    // A head cut off midway (partway through the second feature)
    head_truncated: ReadGeoJsonHead(geojson.slice(0, geojson.indexOf("\"B ")), 10),
    head_no_features: ReadGeoJsonHead("{\"type\":\"Feature\",\"geometry\":null}", 10),
    // No crs (the caller treats the value as 4326), and the old-spec EPSG number form
    srid_no_crs: ReadGeoJsonHead("{\"type\":\"FeatureCollection\",\"features\":[{\"type\":\"Feature\",\"properties\":{},\"geometry\":{\"type\":\"Point\",\"coordinates\":[-5000,-35000]}}]}", 10)?.srid,
    srid_code: ReadGeoJsonHead("{\"type\":\"FeatureCollection\",\"crs\":{\"type\":\"EPSG\",\"properties\":{\"code\":6677}},\"features\":[]}", 10)?.srid,
    crs_names: ["urn:ogc:def:crs:EPSG::6668", "EPSG:4326", "urn:ogc:def:crs:OGC:1.3:CRS84", "urn:ogc:def:crs:EPSG:6.6:4612", "local"].map(EpsgOfCrsName),
}

// ------------------------------------------------------------------ KML

const kml = `<?xml version="1.0"?><kml><Document><Placemark><name>a</name><ExtendedData><SchemaData><SimpleData name="code">1</SimpleData></SchemaData></ExtendedData>
<Polygon><outerBoundaryIs><LinearRing><coordinates>139.1,35.1 139.2,35.1 139.2,35.2 139.1,35.1</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
<Placemark id="b"><Data name="note"><value>x</value></Data><Polygon><outerBoundaryIs><LinearRing><coordinates>139.3,35.3 139.4,35.3 139.3,35.3</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
<PlacemarkX/></Document></kml>`
const kmlBytes = new TextEncoder().encode(kml)
result.kml = {
    counts: [1, 5, 11, kmlBytes.length].map(n => countChunks(kmlBytes, n, () => new KmlPlacemarkCounter())),
    head: ReadKmlHead(kml, 10),
    bbox: BBoxOfPoints(ReadKmlHead(kml, 10).points),
    // If Polygon and LineString are mixed the geometry type is not decided (LinearRing is a ring of a Polygon, so it is not counted)
    mixed_shape: ReadKmlHead("<Placemark><LineString><coordinates>1,2 3,4</coordinates></LineString></Placemark><Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>1,2 3,4 1,2</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>", 10).shape,
}

// ------------------------------------------------------------------ header-only Shapefile and full Shapefile (DuckDB)

const workDir = mkdtempSync(path.join(tmpdir(), "golden-preread-"))
const { instance, connection: conn } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
await conn.run("LOAD spatial")
const describe = async (shp: string) => (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ST_Read('${shp}')`)).getRowObjectsJS()
    .map(r => `${r.column_name}:${r.column_type}`)
/** Built the same way as the web UI's ImportPreview.shapefileSchema (.shp and .shx are headers only; .dbf is field definitions only; .prj as is). */
const writeHeaderOnly = (dir: string, shp: Uint8Array, dbf: Uint8Array, prj: string | null, encoding: string) => {
    const head = shp.slice(0, 100)
    new DataView(head.buffer).setInt32(24, 50, false)
    writeFileSync(path.join(dir, "x.shp"), head)
    writeFileSync(path.join(dir, "x.shx"), head)
    const h = ReadDbfHeader(dbf)!
    const d = new Uint8Array(h.headerBytes + 1)
    d.set(dbf.subarray(0, h.headerBytes))
    new DataView(d.buffer).setUint32(4, 0, true)
    d[d.length - 1] = 0x1a
    writeFileSync(path.join(dir, "x.dbf"), encoding === "utf-8" ? d : TranscodeDbf(d, encoding).data)
    writeFileSync(path.join(dir, "x.cpg"), "UTF-8")
    if (prj !== null) { writeFileSync(path.join(dir, "x.prj"), prj) }
    return path.join(dir, "x.shp")
}
const compare = async (name: string, files: Record<string, Uint8Array>, encoding: string) => {
    const full = path.join(workDir, `${name}_full`)
    const header = path.join(workDir, `${name}_header`)
    for (const d of [full, header]) { mkdirSync(d) }
    const stem = Object.keys(files).find(f => f.endsWith(".shp"))!.replace(/\.shp$/, "")
    for (const [f, b] of Object.entries(files)) {
        const out = f.endsWith(".dbf") && encoding !== "utf-8" ? TranscodeDbf(b, encoding).data : b
        writeFileSync(path.join(full, path.basename(f)), out)
    }
    writeFileSync(path.join(full, `${path.basename(stem)}.cpg`), "UTF-8")
    const prj = files[`${stem}.prj`] ? new TextDecoder().decode(files[`${stem}.prj`]) : null
    const a = await describe(path.join(full, `${path.basename(stem)}.shp`))
    const b = await describe(writeHeaderOnly(header, files[`${stem}.shp`], files[`${stem}.dbf`], prj, encoding))
    return { full: a, header_only: b, same: JSON.stringify(a) === JSON.stringify(b) }
}
// A Shapefile with a .prj is made by writing it out with DuckDB (EPSG:6677, UTF-8)
const made = path.join(workDir, "made")
mkdirSync(made)
await conn.run(`COPY (SELECT 1::INTEGER AS id, '避難所'::VARCHAR AS name, ST_Point(-5000, -35000) AS geom UNION ALL SELECT 2, '公園', ST_Point(-4000, -36000))
    TO '${path.join(made, "s.shp")}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:6677', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
const madeFiles = Object.fromEntries(readdirSync(made).map(f => [f, new Uint8Array(readFileSync(path.join(made, f)))]))
result.header_only = {
    sjis_noprj: await compare("tokyo", zip, "shift_jis"),
    with_prj: await compare("s", madeFiles, "utf-8"),
}

conn.closeSync()
instance.closeSync()
compareGolden(GOLDEN_PATH, result)
