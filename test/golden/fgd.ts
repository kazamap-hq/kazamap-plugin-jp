// Golden test for Basic Map Information (Kiban Chizu Joho). Does not touch the DB (only DuckDB and GDAL).
//
// - plugins/all_jp/jp/shared/fgd.ts (the jp pack's readers jp.fgd and jp.fgd_dem): kind from the file name, GML scan and .gfs, DEM reading
// - server_preview.ts: the list of kinds of a placed file (no extension) and the first rows of the first mesh of the chosen kind (GeoParquet)
// - PrepareReaderTable in source.ts: extracts only the GML of the chosen kind from a zip (one level of nested zip too) and writes a .gfs -> read.ts UNIONs per mesh
// Plan and preview formats keep the pre-pack ids (fgd, fgd_dem); this also checks that they are read as jp.fgd and jp.fgd_dem through aliases.
// The samples are built here to match the "Basic Map Information download data file specification" (the real files need a login to download).
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/fgd.ts

import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { strToU8, zipSync } from "../../../../api/test/golden/deps/fflate"
import { compareGolden } from "../../../../api/test/golden/common"
import { FGD_HEAD, FGD_TAIL, FgdDemXml } from "./fgd_samples"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "fgd.golden.json")

const { FgdClassOfName, FgdGfs, FgdPackOfName, FgdVectorClasses, FgdDemClasses, IsFgdXml, ParseFgdDem, ScanFgdXml } = await import("../../jp/shared/fgd")
const { GeoJsonEntries, SniffZipFormat } = await import("../../../../shared/ingest/zip")
const { ParseImportPlan } = await import("../../../../shared/types/import")
// runner.ts and raster.ts import each other. Reading raster.ts first fails (ReferenceError) because the table in runner.ts (raster: RasterIngestRunner)
// is not yet initialized, so read runner.ts first.
await import("@src/manager/ingest/runner")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ReadSource } = await import("@src/manager/ingest/read")
const { PrepareSource, SourceInputs } = await import("@src/manager/ingest/source")
const { RunServerPreview } = await import("@src/manager/ingest/server_preview")
const { PrepareRasterSource } = await import("@src/manager/ingest/raster")
const { DefaultFgdDemClass, ParseFgdDemHeader } = await import("../../jp/shared/fgd")
const { MeshGridOf } = await import("../../../../shared/ingest/raster")

const result: Record<string, unknown> = {}

// ------------------------------------------------------------------ samples

const HEAD = FGD_HEAD
const TAIL = FGD_TAIL
let seq = 0
const id = () => `K${++seq}`
const common = (fid: string, extra = "") => `<fid>${fid}</fid>
<lfSpanFr gml:id="${id()}"><gml:timePosition>2023-04-01</gml:timePosition></lfSpanFr>
<devDate gml:id="${id()}"><gml:timePosition>2023-03-31</gml:timePosition></devDate>
<orgGILvl>2500</orgGILvl>
<vis>表示</vis>${extra}
`
const ring = (lat: number, lon: number, d = 0.0005) => [[lat, lon], [lat + d, lon], [lat + d, lon + d], [lat, lon + d], [lat, lon]].map(p => p.join(" ")).join(" ")
const bldA = (fid: string, lat: number, lon: number, type: string, srs = "fguuid:jgd2011.bl") => `<BldA gml:id="${id()}">
${common(fid)}<area>
<gml:Surface gml:id="${id()}" srsName="${srs}">
<gml:patches><gml:PolygonPatch><gml:exterior><gml:Ring><gml:curveMember><gml:Curve gml:id="${id()}"><gml:segments><gml:LineStringSegment>
<gml:posList>
${ring(lat, lon)}
</gml:posList>
</gml:LineStringSegment></gml:segments></gml:Curve></gml:curveMember></gml:Ring></gml:exterior></gml:PolygonPatch></gml:patches>
</gml:Surface>
</area>
<type>${type}</type>
</BldA>
`
const rdEdg = (fid: string, lat: number, lon: number) => `<RdEdg gml:id="${id()}">
${common(fid)}<loc>
<gml:Curve gml:id="${id()}" srsName="fguuid:jgd2011.bl"><gml:segments><gml:LineStringSegment>
<gml:posList>${lat} ${lon} ${lat + 0.001} ${lon + 0.002}</gml:posList>
</gml:LineStringSegment></gml:segments></gml:Curve>
</loc>
<type>真幅道路</type>
<state>通常部</state>
<lvOrder>0</lvOrder>
</RdEdg>
`
// Name, code (leading 0) and an attribute with no content (lfSpanTo)
const admPt = (fid: string, lat: number, lon: number, name: string, code: string) => `<AdmPt gml:id="${id()}">
${common(fid, "\n<lfSpanTo/>")}<pos>
<gml:Point gml:id="${id()}" srsName="fguuid:jgd2011.bl"><gml:pos>${lat} ${lon}</gml:pos></gml:Point>
</pos>
<type>市区町村</type>
<name>${name}</name>
<admCode>${code}</admCode>
</AdmPt>
`
const BLDA_45 = HEAD + bldA("fgoid:10-00100-11-6130-1", 35.6800, 139.7600, "普通建物") + bldA("fgoid:10-00100-11-6130-2", 35.6810, 139.7610, "堅ろう建物") + TAIL
const BLDA_46 = HEAD + bldA("fgoid:10-00100-11-6131-1", 35.6900, 139.7700, "普通建物") + TAIL
// The real 2025 edition is fguuid:jgd2024.bl (lat/lon equal JGD2011, so 6668)
const BLDA_JGD2024 = HEAD + bldA("fgoid:10-00100-11-6133-1", 35.6900, 139.7700, "普通建物", "fguuid:jgd2024.bl") + TAIL
const BLDA_JGD2000 = HEAD + bldA("fgoid:10-00100-11-6132-1", 35.6900, 139.7700, "普通建物", "fguuid:jgd2000.bl") + TAIL
const RDEDG_45 = HEAD + rdEdg("fgoid:10-00100-21-1", 35.6800, 139.7600) + TAIL
const ADMPT_45 = HEAD + admPt("fgoid:10-00100-31-1", 35.6940, 139.7535, "千代田区", "13101") + admPt("fgoid:10-00100-31-2", 43.0554, 141.3409, "札幌市中央区", "01101") + TAIL

// DEM: 4 columns x 3 rows (fgd_samples.ts)
const DEM_45 = FgdDemXml()

// ------------------------------------------------------------------ scan, .gfs, names

result.names = Object.fromEntries([
    "FG-GML-533945-BldA-20230401-0001.xml",
    "PackDLMap/FG-GML-533945-RdEdg-20230401-0001.zip",
    "FG-GML-5339-45-DEM5A-20161001.xml",
    "FG-GML-5339-45-dem10b-20161001.xml",
    "readme.txt",
    "BldA.xml",
    // An item zip (number, ALL; names seen in the real data) is not a kind
    "FG-GML-533975-11-20251001.zip",
    "FG-GML-533975-ALL-20251001.zip",
].map(n => [n, FgdClassOfName(n)]))
result.packs = Object.fromEntries([
    "FG-GML-533975-11-20251001.zip",
    "FG-GML-533975-ALL-20251001.zip",
    "FG-GML-533975-BldA-20251001-0001.xml",
    "FG-GML-533925-DEM5A-20250822.zip",
    "FG-GML-533975-11-20251001-0001.xml",
].map(n => [n, FgdPackOfName(n)]))
const ARCHIVE_PATHS = [
    "FG-GML-533945-BldA-20230401-0001.zip",
    "FG-GML-533946-BldA-20230401-0001.xml",
    "FG-GML-533945-RdEdg-20230401-0001.xml",
    "FG-GML-533945-AdmPt-20230401-0001.xml",
    "FG-GML-5339-45-DEM5A-20161001.xml",
]
result.archive = {
    sniff: SniffZipFormat(ARCHIVE_PATHS),
    sniff_shapefile: SniffZipFormat(["a.shp", "a.dbf"]),
    // A "download all" zip (contains only item zips)
    sniff_bulk: SniffZipFormat(["FG-GML-533975-10-20251001.zip", "FG-GML-533975-11-20251001.zip"]),
    // GeoJSON zips: only .json (Fude polygons); .geojson plus a description .json; CSV plus a description .json (not GeoJSON); only a description .json; macOS companion files
    sniff_geojson: SniffZipFormat(["2026_131105.json", "2026_131113.json"]),
    sniff_geojson_with_meta: [SniffZipFormat(["data/a.geojson", "data/metadata.json"]), GeoJsonEntries(["data/a.geojson", "data/metadata.json"])],
    sniff_csv_with_json: [SniffZipFormat(["hinanbasho.csv", "metadata.json", "schema.json"]), GeoJsonEntries(["hinanbasho.csv", "schema.json"])],
    sniff_meta_only: SniffZipFormat(["datapackage.json"]),
    sniff_mac_junk: GeoJsonEntries(["a.json", "__MACOSX/._a.json", "._b.json"]),
    vector_classes: FgdVectorClasses(ARCHIVE_PATHS),
    dem_classes: FgdDemClasses(ARCHIVE_PATHS),
    is_xml: [IsFgdXml(BLDA_45.slice(0, 1024)), IsFgdXml("<?xml version=\"1.0\"?><kml></kml>")],
}
const scanJson = (xml: string) => Object.fromEntries([...ScanFgdXml(xml).classes].map(([k, v]) => [k, { properties: [...v.properties.values()], geometry: v.geometry, srsName: v.srsName }]))
result.scan = { blda: scanJson(BLDA_45), admpt: scanJson(ADMPT_45), dem: scanJson(DEM_45) }
result.gfs = FgdGfs(ScanFgdXml(ADMPT_45)).split("\n")

const dem = ParseFgdDem(DEM_45)
result.dem = { ...dem, values: Array.from(dem.values) }
const demError = (xml: string) => { try { ParseFgdDem(xml); return null } catch (e) { return (e as Error).message } }
result.dem_errors = {
    no_envelope: demError(HEAD + TAIL),
    other_order: demError(DEM_45.replace('order="+x-y"', 'order="+y+x"')),
}

// ------------------------------------------------------------------ import (preprocess -> read)

const workDir = mkdtempSync(path.join(tmpdir(), "golden-fgd-"))
const zip = (files: Record<string, string | Uint8Array>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])))
// Download shape: per-mesh zips and plain xml are mixed
const archive = path.join(workDir, "PackDLMap.zip")
writeFileSync(archive, zip({
    "FG-GML-533945-BldA-20230401-0001.zip": zip({ "FG-GML-533945-BldA-20230401-0001.xml": BLDA_45 }),
    "FG-GML-533946-BldA-20230401-0001.xml": BLDA_46,
    "FG-GML-533945-RdEdg-20230401-0001.xml": RDEDG_45,
    "FG-GML-533945-AdmPt-20230401-0001.xml": ADMPT_45,
    "FG-GML-5339-45-DEM5A-20161001.xml": DEM_45,
    // Paths that escape from inside a nested zip are not extracted (ExtractZip)
    "FG-GML-533947-BldA-20230401-0001.zip": zip({ "../../escape.xml": BLDA_46 }),
}))
// Shape of "download all" (seen in the real data): item zips (number, ALL) sit as they are inside <timestamp number>-001.zip.
// The same BldA GML is in both -11- (building outlines) and -ALL- (all items) of the same mesh (only one is read)
const bulk = path.join(workDir, "20261008090542463-001.zip")
writeFileSync(bulk, zip({
    "FG-GML-533945-11-20230401.zip": zip({ "FG-GML-533945-BldA-20230401-0001.xml": BLDA_45, "fmdid23-0401.xml": "<metadata/>" }),
    "FG-GML-533945-ALL-20230401.zip": zip({
        "FG-GML-533945-BldA-20230401-0001.xml": BLDA_45,
        "FG-GML-533945-RdEdg-20230401-0001.xml": RDEDG_45,
        "FG-GML-533945-AdmPt-20230401-0001.xml": ADMPT_45,
        "fmdid23-0401.xml": "<metadata/>",
    }),
    "FG-GML-533946-11-20230401.zip": zip({ "FG-GML-533946-BldA-20230401-0001.xml": BLDA_46 }),
}))
const single = path.join(workDir, "FG-GML-533945-RdEdg-20230401-0001.xml")
writeFileSync(single, RDEDG_45)
const jgd2000 = path.join(workDir, "FG-GML-533948-BldA-20080401-0001.xml")
writeFileSync(jgd2000, BLDA_JGD2000)
const jgd2024 = path.join(workDir, "FG-GML-533949-BldA-20250701-0001.xml")
writeFileSync(jgd2024, BLDA_JGD2024)

let run = 0
const read = async (file: string, plan: Record<string, unknown>) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "fgd", source: { type: "upload", filename: path.basename(file) },
        target: { schema: "golden_fgd", table: "t" }, geometry: { type: "native" }, ...plan,
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const dir = path.join(workDir, `run_${++run}`)
    const { instance, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        // Same as the child process (ingest_child.ts): preprocess per input (source.layers) and line up the mesh files
        const inputs = SourceInputs(parsed.plan as any, file)
        const sources = []
        for (const [index, source] of inputs.entries()) {
            const prepared = await PrepareSource(parsed.plan as any, source, dir, { maxExtractBytes: 10 * 1024 * 1024, signal: new AbortController().signal, index })
            sources.push(...(prepared.paths ?? [prepared.path]).map(f => ({ path: f, layer: source.layer, label: source.label })))
        }
        const files = sources.map(f => f.path)
        const r = await ReadSource(connection, parsed.plan as any, files, workDir, [], {}, sources.map(f => ({ layer: f.layer, label: f.label })))
        const rows: unknown[] = []
        for await (const chunk of r.rows()) { rows.push(...chunk) }
        return {
            files: files.map(f => path.relative(dir, f)),
            columns: r.columns, geometry: r.geometry, rows: r.rowCount,
            // Geometry (HEXWKB) is turned into WKT with DuckDB for viewing
            values: await Promise.all((rows as (string | null)[][]).map(async row => {
                const hex = row[row.length - 1]
                const wkt = hex ? (await connection.runAndReadAll("SELECT ST_AsText(ST_GeomFromHEXWKB(?)) AS w", [hex])).getRowObjectsJS()[0].w : null
                return [...row.slice(0, -1), wkt]
            })),
        }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}

result.read = {
    // UNION of 2 meshes (a nested zip and plain xml). Paths that escape from inside a nested zip are not extracted
    blda: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip", layer: "BldA" } }),
    // Choose line and attribute columns
    rdedg_columns: await read(archive, {
        source: { type: "upload", filename: "PackDLMap.zip", layer: "RdEdg" },
        columns: [{ source: "fid", name: "fid" }, { source: "type", name: "road_type" }, { source: "lfSpanFr", name: "valid_from", type: "date" }],
    }),
    // Point, name, code (kept as string) and an attribute with no content
    admpt: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip", layer: "AdmPt" } }),
    // Two kinds in one table (source.layers, kz_source). They are polygons and lines, so the geometry type is Geometry
    layers_blda_rdedg: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip", layers: ["BldA", "RdEdg"] }, source_column: true }),
    // Per-input transform: even if one input (BldA) is 2 meshes = 2 files, the files of that input are UNIONed first and then the transform is applied
    // (input_rows is the total count of BldA; applying per file would give per-file counts). It is not applied to RdEdg (NULL)
    layers_input_transform: await read(archive, {
        source: { type: "upload", filename: "PackDLMap.zip", layers: ["BldA", "RdEdg"], input_reads: { BldA: { transform: { sql: "SELECT *, count(*) OVER () AS input_rows FROM source" } } } },
        source_column: true,
    }),
    // No kind given (there are several), a missing kind, and DEM cannot be imported into a table
    no_layer: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip" } }),
    unknown_layer: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip", layer: "WA" } }),
    dem_as_table: await read(archive, { source: { type: "upload", filename: "PackDLMap.zip", layer: "DEM5A" } }),
    // "Download all": BldA has 2 meshes, 533945 (the same GML in -11- and -ALL- counts once) and 533946. RdEdg exists only in -ALL-
    bulk_blda: await read(bulk, { source: { type: "upload", filename: path.basename(bulk), layer: "BldA" } }),
    bulk_rdedg: await read(bulk, { source: { type: "upload", filename: path.basename(bulk), layer: "RdEdg" } }),
    bulk_no_layer: await read(bulk, { source: { type: "upload", filename: path.basename(bulk) } }),
    // Pass only one xml (the kind comes from the content)
    single_xml: await read(single, {}),
    // JGD2000 (the old datum) is 4612
    jgd2000: await read(jgd2000, { source: { type: "upload", filename: path.basename(jgd2000), layer: "BldA" } }),
    // JGD2024 (2025 edition) is 6668
    jgd2024: await read(jgd2024, { source: { type: "upload", filename: path.basename(jgd2024), layer: "BldA" } }),
    // transform can be used too
    transform: await read(archive, {
        source: { type: "upload", filename: "PackDLMap.zip", layer: "BldA" },
        transform: { sql: "SELECT fid, type, ST_Area(ST_Transform(area, 'EPSG:6668', 'EPSG:6677', always_xy := true)) > 0 AS has_area, area FROM source WHERE type = '普通建物'" },
    }),
}

// ------------------------------------------------------------------ DEM (raster; up to laying out as EHdr. The COG conversion uses the same GDAL as rasters.ts)

// The mesh to the east (same 4 x 3) and a coarser kind (DEM10B)
const DEM_46 = FgdDemXml("35.0 139.004", "35.003 139.008", "0 0")
const DEM_10B = DEM_45.replace("<gml:high>3 2</gml:high>", "<gml:high>1 1</gml:high>")
result.dem_grid = {
    two_meshes: MeshGridOf([ParseFgdDemHeader(DEM_45), ParseFgdDemHeader(DEM_46)]),
    mixed: (() => { try { return MeshGridOf([ParseFgdDemHeader(DEM_45), ParseFgdDemHeader(DEM_10B)]) } catch (e) { return (e as Error).message } })(),
    default_class: [DefaultFgdDemClass(["DEM10B", "DEM5A"]), DefaultFgdDemClass(["DEM10B"]), DefaultFgdDemClass(["DEMX"]), DefaultFgdDemClass([])],
}
const demZip = path.join(workDir, "dem.zip")
writeFileSync(demZip, zip({
    "FG-GML-5339-45-DEM5A-20161001.xml": DEM_45,
    "FG-GML-5339-46-DEM5A-20161001.zip": zip({ "FG-GML-5339-46-DEM5A-20161001.xml": DEM_46 }),
    "FG-GML-5339-45-DEM10B-20161001.xml": DEM_10B,
}))
const demRaster = async (file: string, entry?: string) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "raster", format: "fgd_dem", name: "dem", source: { type: "upload", filename: "dem.zip", ...(entry ? { entry } : {}) },
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const dir = path.join(workDir, `raster_${++run}`)
    try {
        const r = await PrepareRasterSource(parsed.plan as any, file, dir, 10 * 1024 * 1024, new AbortController().signal)
        const bytes = readFileSync(r.path)
        return {
            path: path.relative(dir, r.path), drivers: r.drivers, srid: r.srid,
            hdr: readFileSync(r.path.replace(/\.bil$/, ".hdr"), "utf-8").split("\n").filter(Boolean),
            values: Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)),
        }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    }
}
// In the real 2016 10 m edition the kind is lowercase (dem10b), and repeated identical values shrink it 365 times (the extraction limit is not 20 times the zip size but whether it fits the configured limit)
const demSmall = path.join(workDir, "dem10b.zip")
writeFileSync(demSmall, zip({ "FG-GML-5339-45-dem10b-20161001.xml": DEM_45.replace("</Dataset>", " ".repeat(1024 * 1024) + "</Dataset>") }))
const demJgd2024 = path.join(workDir, "staged_dem_2024")
writeFileSync(demJgd2024, FgdDemXml("35.0 139.0", "35.003 139.004", "1 0", "fguuid:jgd2024.bl"))
const demXml = path.join(workDir, "staged_dem")
writeFileSync(demXml, DEM_45)
result.dem_raster = {
    // Default is DEM5A (2 meshes laid out east-west; nested zips too)
    default: await demRaster(demZip),
    dem10b: await demRaster(demZip, "DEM10B"),
    unknown: await demRaster(demZip, "DEM1A"),
    lowercase_highly_compressed: await demRaster(demSmall),
    lowercase_entry: await demRaster(demSmall, "dem10b"),
    // One GML of a placed file (no extension)
    single: await demRaster(demXml),
    jgd2024: await demRaster(demJgd2024),
}

// ------------------------------------------------------------------ server preview (placed files have no extension)

const staged = path.join(workDir, "staged_zip")
copyFileSync(archive, staged)
const stagedBulk = path.join(workDir, "staged_bulk")
copyFileSync(bulk, stagedBulk)
const stagedXml = path.join(workDir, "staged_xml")
copyFileSync(single, stagedXml)
const preview = async (sourcePath: string, action: "inspect" | "rows", layer?: string) => {
    const previewDir = path.join(workDir, `preview_${path.basename(sourcePath)}`)
    const outFile = path.join(previewDir, `rows_${++run}.parquet`)
    try {
        const r = await RunServerPreview({
            type: "preview", action, format: "fgd", sourcePath, layer, workDir: previewDir,
            outFile, rowLimit: 5000, maxExtractBytes: 10 * 1024 * 1024,
        })
        if (action === "inspect") { return r }
        const { instance, connection } = await OpenIngestDuckDB()
        try {
            const types = (await connection.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${outFile}')`)).getRowObjectsJS().map(d => `${d.column_name}:${d.column_type}`)
            return { ...r, types }
        } finally {
            connection.closeSync()
            instance.closeSync()
        }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    }
}
result.server_preview = {
    inspect: await preview(staged, "inspect"),
    // With no kind given, the first kind (AdmPt in name order). For BldA only the first mesh (the one in the zip of 533945, first in name order)
    rows_default: await preview(staged, "rows"),
    rows_blda: await preview(staged, "rows", "BldA"),
    rows_unknown: await preview(staged, "rows", "WA"),
    // "Download all": the kind comes from the name inside the item zip
    bulk_inspect: await preview(stagedBulk, "inspect"),
    bulk_rows_blda: await preview(stagedBulk, "rows", "BldA"),
    xml_inspect: await preview(stagedXml, "inspect"),
    xml_rows: await preview(stagedXml, "rows"),
}

compareGolden(GOLDEN_PATH, result)
