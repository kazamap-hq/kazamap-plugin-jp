// Golden test for Japan-specific handling (1). Does not touch the DB (only DuckDB).
//
// - shared/ingest/normalize.ts: full-width -> half-width, hyphen variants, number notations, Japanese eras. The JS version and the DuckDB macros give the same results; guessing from values
// - shared/ingest/mesh.ts: standard regional mesh code -> extent (JS version and DuckDB macro agree), column guessing
// - shared/ingest/sheet_layout.ts: building multi-row headers, total rows, note rows, layout guessing
// - shared/ingest/ksj_presets.ts: column-name presets of National Land Numerical Information
// - read.ts: mesh, normalize, header_rows > 1, exclude_rows (the xlsx is fixtures/ingest/kami_layout.xlsx, made with exceljs:
//   with a title row, a 2-row header with merged cells, a total row, an empty row in the middle, a note row, numbers in full-width and with triangle or minus signs, and Japanese eras)
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/ingest_ja.ts

import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ingest_ja.golden.json")
const FIXTURES = path.join(HERE, "fixtures", "ingest")

const { ApplyNormalizers, GuessValueNormalize, HalfWidth } = await import("../../../../shared/ingest/normalize")
// The mesh comes from the jp pack's grid
const { MeshBounds, LooksLikeMeshColumn } = await import("../../jp/shared/mesh")
const { CombineHeaderRows, GuessSheetLayout, IsNoteRow, IsTotalRow } = await import("../../../../shared/ingest/sheet_layout")
// The column presets of National Land Numerical Information are in the jp pack. How they are applied is in the core column_presets.ts
const { DetectColumnPresets: DetectKsjPresets, ColumnPresetLookupsOf: KsjLookupsOf, ColumnPresetColumnOf: KsjPresetColumnOf } = await import("../../../../shared/ingest/column_presets")
const { ColumnPresets } = await import("../../../../shared/plugin/registry")
const KSJ_PRESETS = ColumnPresets()
const { GuessGeometry } = await import("../../../../shared/ingest/geometry_guess")
const { IngestMacrosSql } = await import("../../../../shared/ingest/duckdb_types")
const { ParseImportPlan } = await import("../../../../shared/types/import")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ReadSource } = await import("@src/manager/ingest/read")

const result: Record<string, unknown> = {}
const workDir = mkdtempSync(path.join(tmpdir(), "golden-ja-"))
const { instance, connection: conn } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
for (const sql of IngestMacrosSql()) { await conn.run(sql) }

/** A DuckDB string literal. */
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
const sqlValue = async (expr: string) => (await conn.runAndReadAll(`SELECT ${expr} AS v`)).getRowObjectsJS()[0].v as unknown

// ------------------------------------------------------------------ normalization (JS and SQL)

// Result keys keep the pre-pack ids (date_ja is ja_jp.date_ja of the language pack ja_jp and the macro kz_ja_jp_date_ja; it used to be jp.date_ja of the jp pack)
const MACROS = { half_width: ["half_width", "kz_half_width"], hyphen: ["hyphen", "kz_hyphen"], number: ["number", "kz_number"], date_ja: ["ja_jp.date_ja", "kz_ja_jp_date_ja"] } as const
const SAMPLES: Record<keyof typeof MACROS, string[]> = {
    half_width: ["ＡＢＣ　１２３", "ｶﾀｶﾅ", "全角！＂＃＄％＆＇（）～", "一丁目１－２"],
    hyphen: ["1ー2ー3ー4", "一丁目1−2", "センター", "東京―大阪", "A‐B‑C–D—E", "１ー２", "ｰ", "亠"],
    number: ["６６，６８０", "△３３，５５７", "▲1,234.5", "−12", " 1 234 ", "－５", "", "abc", "+3.5e2"],
    date_ja: ["令和5年1月1日", "R5.1.1", "H31/4/30", "令和元年5月1日", "Ｒ５．１．１", "2023年4月1日", "2023/4/1", "昭和64年1月7日", "s64.1.7", "明治45年7月30日", "x", " ",
        // A value with a time (2026-10-27; becomes YYYY-MM-DD HH:MM:SS; values that do not fit the shape are left as they are)
        "2026年03月02日 13時30分", "令和8年3月2日13時5分9秒", "2026/3/2 13:30", "2026-03-02T09:05:07", "２０２６年３月２日　１３時", "2026年3月2日 13時30分 x"],
}
const normalizers: Record<string, unknown> = {}
const mismatches: string[] = []
for (const [kind, values] of Object.entries(SAMPLES) as [keyof typeof MACROS, string[]][]) {
    normalizers[kind] = []
    for (const v of values) {
        const js = ApplyNormalizers(v, [MACROS[kind][0]])
        const sql = await sqlValue(`${MACROS[kind][1]}(${lit(v)})`)
        if (js !== sql) { mismatches.push(`${kind}: ${JSON.stringify(v)} js=${JSON.stringify(js)} sql=${JSON.stringify(sql)}`) }
        ;(normalizers[kind] as unknown[]).push([v, js])
    }
}
// Full-width -> half-width must match between ansuko's toHalfWidth and the SQL table for every character
let halfWidthDiff = 0
for (let cp = 0xff00; cp <= 0xff70; cp++) {
    const ch = String.fromCharCode(cp)
    if (HalfWidth(ch) !== await sqlValue(`kz_half_width(${lit(ch)})`)) { halfWidthDiff++ }
}
if (HalfWidth("　") !== await sqlValue("kz_half_width('　')")) { halfWidthDiff++ }
result.normalize = {
    samples: normalizers,
    js_sql_mismatches: mismatches,
    half_width_table_diff: halfWidthDiff,
    combined: ApplyNormalizers("　ＡＢ－１２３　", ["half_width", "hyphen"]),
    // Type conversion (Japanese eras and numbers)
    // A value with a time gives the time with a timestamp type, and only the date with a date type
    cast_time: await sqlValue(`[CAST(kz_ja_jp_date_ja('2026年03月02日 13時30分') AS TIMESTAMP)::VARCHAR, CAST(kz_ja_jp_date_ja('2026年03月02日 13時30分') AS DATE)::VARCHAR]`),
    cast: await sqlValue(`[CAST(kz_ja_jp_date_ja('令和5年4月1日') AS DATE)::VARCHAR, CAST(kz_number('△３３，５５７') AS INTEGER)::VARCHAR, CAST(kz_number('1,234.5') AS DOUBLE)::VARCHAR]`),
}

result.value_guess = Object.fromEntries(Object.entries({
    comma: ["1,234", "56", "７８９"],
    negative: ["△100", "200"],
    decimal: ["1,234.5", "6"],
    big: ["3,000,000,000"],
    code: ["01101", "01102"],
    // A plain numeric string also becomes a number (no normalization is applied)
    plain_int: ["260486", "131016"],
    plain_decimal: ["1.5", "-2"],
    plain_with_space: [" 12 ", "3"],
    plain_text: ["東京", "1,234"],
    wareki: ["令和5年1月1日", "R5.1.2", "2023/1/3"],
    // If even one value has a time, it is a datetime (timestamp)
    wareki_time: ["2026年03月02日 13時30分", "2026年03月03日"],
    empty: [null, ""],
}).map(([k, values]) => [k, GuessValueNormalize("value", "VARCHAR", values)]))
result.value_guess_non_varchar = GuessValueNormalize("value", "BIGINT", ["1,234"])
// A code column stays text even if its values are digits. A column that DuckDB read as an integer too
result.value_guess_code = Object.fromEntries(([
    ["団体コード", "VARCHAR", ["13101", "13102"]],
    ["city_code", "BIGINT", ["13101"]],
    ["cityCode", "VARCHAR", ["１３１０１"]],
    ["郵便番号", "VARCHAR", ["1000001"]],
    ["KEY_CODE", "BIGINT", ["53394611"]],
    ["N03_007", "VARCHAR", ["13101"]],
    ["P29_003", "BIGINT", ["16001"]],
    ["no", "INTEGER", ["1", "2"]],
    // Even with a code-like column name, values that are not digits are not guessed (stay text)
    ["code", "VARCHAR", ["A-1"]],
    // Digits in a column whose name is not a code are numbers
    ["population", "BIGINT", ["1000"]],
    ["人口", "VARCHAR", ["1,200"]],
] as [string, string, string[]][]).map(([n, t, v]) => [`${n}:${t}`, GuessValueNormalize(n, t, v)]))
// Integer columns of typed formats (FileGDB, GPKG, etc.) stay integers even with code-like names. String columns stay as before
result.value_guess_typed_source = Object.fromEntries(([
    ["OBJECTID", "INTEGER", ["1", "2"]],
    ["city_code", "BIGINT", ["13101"]],
    ["city_code", "VARCHAR", ["01101"]],
] as [string, string, string[]][]).map(([n, t, v]) => [`${n}:${t}`, GuessValueNormalize(n, t, v, { fromText: false })]))

// ------------------------------------------------------------------ mesh

// 53394681 has digit 8 in the latitude direction of the 3rd order (correct, since the 3rd order is 0-9). 53394611245 has 5 in the 1/8 digit and 5339461 has 7 digits, so neither corresponds
const MESH_CODES = ["5339", "533946", "53394611", "533946111", "5339461124", "53394611243", "５３３９-４６-１１", 53394611, "53394681", "53394611245", "5339461", "abc", ""]
const meshes: unknown[] = []
const meshMismatch: string[] = []
const round = (n: number) => Math.round(n * 1e9) / 1e9
for (const code of MESH_CODES) {
    const js = MeshBounds(String(code))
    const row = (await conn.runAndReadAll(`SELECT ST_XMin(g) AS minx, ST_YMin(g) AS miny, ST_XMax(g) AS maxx, ST_YMax(g) AS maxy
        FROM (SELECT kz_jp_mesh_polygon(${typeof code === "number" ? code : lit(code)}) AS g)`)).getRowObjectsJS()[0] as Record<string, number | null>
    const sql = row.minx === null ? null : [row.minx, row.miny, row.maxx, row.maxy].map(n => round(n as number))
    const jsArr = js ? [js.minX, js.minY, js.maxX, js.maxY].map(round) : null
    // Must match with no error (both divide a 1/8-second integer once)
    const exact = row.minx === null ? null : [row.minx, row.miny, row.maxx, row.maxy]
    if (JSON.stringify(exact) !== JSON.stringify(js ? [js.minX, js.minY, js.maxX, js.maxY] : null)) { meshMismatch.push(String(code)) }
    meshes.push([code, js?.digits ?? null, jsArr])
}
result.mesh = {
    bounds: meshes,
    js_sql_mismatches: meshMismatch,
    looks_like: {
        by_value_8: LooksLikeMeshColumn("code", ["53394611", "53394612", "53394621"]),
        by_name_4: LooksLikeMeshColumn("mesh1", ["5339", "5340"]),
        no_name_4: LooksLikeMeshColumn("year", ["2020", "2021"]),
        key_code_6: LooksLikeMeshColumn("KEY_CODE", ["533946", "533945"]),
        mixed_digits: LooksLikeMeshColumn("mesh", ["5339", "53394611"]),
        date_like: LooksLikeMeshColumn("d", ["20240101", "20240102"]),
    },
    guess: GuessGeometry([
        { name: "人口", duckType: "BIGINT", values: ["100", "200"] },
        { name: "KEY_CODE", duckType: "BIGINT", values: ["53394611", "53394612"] },
    ]),
    // Latitude/longitude by column name come before mesh
    guess_lonlat_first: GuessGeometry([
        { name: "mesh", duckType: "VARCHAR", values: ["53394611"] },
        { name: "lon", duckType: "DOUBLE", values: ["139.7"] },
        { name: "lat", duckType: "DOUBLE", values: ["35.6"] },
    ]),
}

// ------------------------------------------------------------------ headers, total rows, note rows

const KAMI_ROWS: (string | null)[][] = [
    ["市区町村別人口（令和5年1月1日現在）", null, null, null, null, null],
    [null, null, null, null, null, null],
    ["市区\n町村", "コード", "人口", null, null, "調査日"],
    [null, null, "総数", "男", "女", null],
    ["合　計", null, "1,234,567", "600,000", "634,567", null],
    ["千代田区", "131016", "６６，６８０", "３３，１２３", "３３，５５７", "令和5年1月1日"],
    ["中央区", "131024", "174,074", "83,000", "91,074", "R5.1.1"],
    [null, null, null, null, null, null],
    ["港区", "131032", "260486", "128000", "132486", "H31.4.30"],
    ["※ 住民基本台帳による", null, null, null, null, null],
    ["渋谷区", "131130", "240,000", "115,000", "125,000", "令和元年5月1日"],
    [null, null, null, null, null, null],
    ["（注）外国人を含む", null, null, null, null, null],
]
result.sheet_layout = {
    combine: CombineHeaderRows([KAMI_ROWS[2], KAMI_ROWS[3]], 6),
    combine_three: CombineHeaderRows([["地域", "人口", null, null, null], [null, "2020", null, "2025", null], [null, "男", "女", "男", "女"]], 5),
    combine_duplicates: CombineHeaderRows([["a", "a", null], [null, null, null]], 3),
    total: [["合　計", "1"], ["計"], ["Total"], ["", "総数"], ["合計人口"], ["千代田区", "合計"]].map(r => IsTotalRow(r)),
    note: [["※ 注"], ["(注) x"], ["出典：総務省"], ["注意事項", "1"], ["東京"]].map(r => IsNoteRow(r)),
    guess: GuessSheetLayout(KAMI_ROWS),
    // If the header is on the first row and no rows are removed as a one-row header, nothing is guessed
    guess_plain: GuessSheetLayout([["a", "b"], ["1", "2"]]),
    // If a title row follows an empty row (another table), stop there
    guess_two_tables: GuessSheetLayout([["タイトル", null, null], ["a", "b", "c"], ["1", "2", "3"], [null, null, null], ["表2", null, null], ["x", "y", "z"]]),
    // dataEndRow is null if it does not end with the rows read
    guess_open: GuessSheetLayout([["t", null], [null, null], ["a", "b"], ["1", "2"], ["3", "4"]]),
}

// ------------------------------------------------------------------ National Land Numerical Information

result.ksj = {
    presets: KSJ_PRESETS.map(p => p.id),
    detect_n03: DetectKsjPresets(["N03_001", "N03_002", "N03_003", "N03_004", "N03_005", "N03_007", "OGC_FID"]).map(r => [r.preset.id, r.matched]),
    detect_p11: DetectKsjPresets(["P11_001", "P11_002", "P11_003_01", "P11_003_02", "P11_004_01"]).map(r => [r.preset.id, r.matched]),
    detect_none: DetectKsjPresets(["name", "N03_001"]),
    lowercase: KsjPresetColumnOf(KSJ_PRESETS[0], "n03_004"),
    pattern: KsjPresetColumnOf(KSJ_PRESETS.find(p => p.id === "jp.ksj.p11")!, "P11_003_12"),
    // Only columns with a code table become lookups (the name is the code column's name + _name; _code is dropped)
    lookups_p29: KsjLookupsOf(KSJ_PRESETS.find(p => p.id === "jp.ksj.p29")!, ["P29_001", "P29_003", "P29_004", "P29_006", "P29_007"])
        .map(l => ({ source: l.source, name: l.name, label: l.label, size: Object.keys(l.values).length, sample: Object.entries(l.values)[0] })),
    lookups_p11: KsjLookupsOf(KSJ_PRESETS.find(p => p.id === "jp.ksj.p11")!, ["P11_001", "P11_004_01", "P11_004_02"]).map(l => [l.source, l.name]),
}

// ------------------------------------------------------------------ read.ts

const read = async (file: string | string[], plan: Record<string, unknown>, labels?: string[]) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", source: labels ? { type: "upload", filename: "inputs.zip", entries: labels } : { type: "upload", filename: path.basename(Array.isArray(file) ? file[0] : file) },
        target: { schema: "golden_ja", table: "t" }, geometry: { type: "none" }, ...plan,
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const { instance: inst, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, file, workDir, [], {}, (labels ?? []).map(label => ({ label })))
        const rows: unknown[] = []
        for await (const chunk of r.rows()) { rows.push(...chunk) }
        return { columns: r.columns, geometry: r.geometry, rows: r.rowCount, null_geometry_rows: r.nullGeometryRows, values: rows }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    } finally {
        connection.closeSync()
        inst.closeSync()
    }
}

const xlsx = path.join(workDir, "kami.xlsx")
copyFileSync(path.join(FIXTURES, "kami_layout.xlsx"), xlsx)
const KAMI_COLUMNS = [
    { source: "市区 町村", name: "name" },
    { source: "コード", name: "code" },
    { source: "人口_総数", name: "total", type: "integer", normalize: ["number"] },
    { source: "人口_男", name: "male", type: "integer", normalize: ["number"] },
    { source: "人口_女", name: "female", type: "integer", normalize: ["number"] },
    { source: "調査日", name: "surveyed", type: "date", normalize: ["date_ja"] },
]
const csv = path.join(workDir, "multi.csv")
writeFileSync(csv, [
    "地区,人口,,面積",
    ",男,女,",
    "合計,\"1,000\",\"1,100\",10",
    "A町,\"４００\",△5,1.5",
    "B町,600,\"1,105\",8.5",
].join("\n") + "\n")
const schoolCsv = path.join(workDir, "school.csv")
writeFileSync(schoolCsv, [
    "P29_003,P29_004,P29_006",
    "16001,千代田小学校,3",
    "16004, 都立高校 ,2",
    "99999,不明な学校,",
].join("\n") + "\n")
const SCHOOL_CODES = { "16001": "小学校", "16004": "高等学校" }
const meshCsv = path.join(workDir, "mesh.csv")
writeFileSync(meshCsv, [
    "KEY_CODE,住所,人口",
    "53394611,一丁目1ー2,\"1,200\"",
    "５３３９４６１２,センター2―3,300",
    "x,,",
].join("\n") + "\n")
// The file has columns starting with kz_. Only kz_uid is used as the row's kz_uid (see golden sync), so a different name is used here
const reservedA = path.join(workDir, "reserved_a.csv")
writeFileSync(reservedA, "id,kz_source,KZ_Memo\n1,fileA,u1\n")
const reservedB = path.join(workDir, "reserved_b.csv")
writeFileSync(reservedB, "id,name\n2,y\n")
// A column whose first data cell is empty (read_xlsx guesses DOUBLE by default and failed on a later row's katakana text; a "memo" column of a real tree export).
// Width is only numeric cells; height is numeric from the first row
const memoXlsx = path.join(workDir, "memo.xlsx")
await conn.run(`COPY (SELECT * FROM (VALUES ('a', NULL, NULL, 1.5), ('b', 'ソケイ', 2, 2), ('c', NULL, 3.5, 3)) t("名前", "メモ", "幅", "高さ"))
    TO '${memoXlsx}' (FORMAT xlsx, HEADER true)`)

result.read = {
    // When columns is omitted, columns starting with kz_ are imported with a src_ prefix (column_case: lower takes effect before the prefix)
    reserved_renamed: await read(reservedA, { format: "csv", column_case: "lower" }),
    // kz_source of source_column is the input's name. The file's kz_source becomes src_kz_source (input count 2 and 1)
    reserved_source_column: await read([reservedA, reservedB], { format: "csv", source_column: true }, ["reserved_a.csv", "reserved_b.csv"]),
    reserved_source_column_single: await read([reservedA], { format: "csv", source_column: true }, ["reserved_a.csv"]),
    // When columns is written, the file's kz_source can be given as source (separate from the column of the input's name)
    reserved_source_column_columns: await read([reservedA, reservedB], {
        format: "csv", source_column: true, columns: [{ source: "id", name: "id" }, { source: "kz_source", name: "original_source" }],
    }, ["reserved_a.csv", "reserved_b.csv"]),
    xlsx_layout: await read(xlsx, { format: "xlsx", range: "A3:F13", header_rows: 2, exclude_rows: ["total", "note"], columns: KAMI_COLUMNS }),
    // Total and note rows are not removed (empty rows are). Columns with no type are text
    xlsx_layout_keep: await read(xlsx, { format: "xlsx", range: "A3:F13", header_rows: 2 }),
    // Reading without building headers: a column whose first data row is empty is read as a string (text if no type is given; converted if given)
    xlsx_empty_first_row: await read(memoXlsx, { format: "xlsx" }),
    xlsx_empty_first_row_typed: await read(memoXlsx, {
        format: "xlsx",
        columns: [{ source: "メモ", name: "memo" }, { source: "幅", name: "width", type: "double precision" }, { source: "高さ", name: "height" }],
    }),
    xlsx_bad_value: await read(xlsx,{ format: "xlsx", range: "A3:F13", header_rows: 2, columns: [{ source: "人口_総数", name: "total", type: "integer" }] }),
    csv_layout: await read(csv, {
        format: "csv", header_rows: 2, exclude_rows: ["total"],
        columns: [
            { source: "地区", name: "district" },
            { source: "人口_男", name: "male", type: "integer", normalize: ["number"] },
            { source: "人口_女", name: "female", type: "integer", normalize: ["number"] },
            { source: "面積", name: "area", type: "double precision" },
        ],
    }),
    mesh: await read(meshCsv, {
        format: "csv", geometry: { type: "mesh", source: "KEY_CODE" },
        columns: [
            { source: "KEY_CODE", name: "key_code", type: "text" },
            { source: "住所", name: "address", normalize: ["half_width", "hyphen"] },
            { source: "人口", name: "population", type: "integer", normalize: ["number"] },
        ],
    }),
    // Value code -> name (the code column stays; a code not in the table, or empty, is NULL)
    lookups_csv: await read(schoolCsv, {
        format: "csv",
        columns: [
            { source: "P29_003", name: "school_type", type: "text" },
            { source: "P29_004", name: "school_name" },
            { source: "P29_006", name: "administrator_code" },
        ],
        lookups: [
            { source: "P29_003", name: "school_type_name", values: SCHOOL_CODES, label: "ksj:P29_003" },
            { source: "P29_006", name: "administrator_name", values: { "2": "都道府県", "3": "市区町村" } },
        ],
    }),
    // Numeric cells of xlsx (DOUBLE, "260486.0") can be looked up too (column C of the Minato ward row is a numeric cell)
    lookups_xlsx_double: await read(xlsx, {
        format: "xlsx", range: "A9:F9", header_rows: 0,
        columns: [{ source: "A", name: "name" }, { source: "C", name: "total" }],
        lookups: [{ source: "C", name: "total_label", values: { "260486": "港区の総数" } }],
    }),
    lookups_missing_source: await read(schoolCsv, { format: "csv", lookups: [{ source: "zzz", name: "z_name", values: { a: "b" } }] }),
    lookups_duplicate_name: await read(schoolCsv, {
        format: "csv", columns: [{ source: "P29_004", name: "name" }],
        lookups: [{ source: "P29_003", name: "name", values: { a: "b" } }, { source: "P29_003", name: "kz_x", values: { a: "b" } }],
    }),
    lookups_empty_values: await read(schoolCsv, { format: "csv", lookups: [{ source: "P29_003", name: "n", values: {} }] }),
    invalid_normalize: await read(meshCsv, { format: "csv", columns: [{ source: "人口", name: "p", type: "text", normalize: ["number"] }] }),
    invalid_both: await read(meshCsv, { format: "csv", columns: [{ source: "人口", name: "p", type: "integer", normalize: ["number", "date_ja"] }] }),
    invalid_exclude: await read(meshCsv, { format: "parquet", exclude_rows: ["total"] }),
}

conn.closeSync()
instance.closeSync()
compareGolden(GOLDEN_PATH, result)
