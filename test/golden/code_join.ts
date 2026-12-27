// Golden test for code_join (joining to boundary data), reference-data scenarios and the inputs of SRID scoring.
//
// - Code keys (shared/ingest/code_join.ts): the JS version and the PG SQL version give the same values; column guessing
// - Scenarios (the jp pack's plugins/all_jp/jp/shared/scenarios.ts and the core shared/ingest/scenarios.ts): initial Plan values, URLs to fetch, allowed hosts
// - Auto fetch (manager/ingest/scenario_fetch.ts): fetch is replaced and returns sample zips of N03 and KEN_ALL built with DuckDB (nothing goes out to the network).
//   Checks of redirect destinations and size limits
// - Importing reference data (N03: UNION of the two prefecture zips, dissolve per code) -> code_join (municipality code, postal code) ->
//   replacement (TRUNCATE + COPY; OID and the uid in tables_info do not change) -> adding geometry later (code_join) ->
//   POST /imports/match, POST /imports/locate, GET /imports/targets, and a role that cannot read the reference data
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/code_join.ts
//
// Redis is db 15 of redis-app (localhost:6380). Creates and drops schema golden_c.
// The sample boundaries are 0.01-degree squares, so areas (1e-4 deg^2) are counted in units of 1.

import "../../../../api/test/golden/deps/ansuko-prototype"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { zipSync } from "../../../../api/test/golden/deps/fflate"
import * as yaml from "../../../../api/test/golden/deps/js-yaml"
import pg from "../../../../api/test/golden/deps/pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "code_join.golden.json")
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024

setupConfig({ import: { max_upload_bytes: MAX_UPLOAD_BYTES, concurrency: 1, default_schema: "golden_c" } })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-codejoin-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("../../../../shared/helpers/db")
const { ParseImportPlan } = await import("../../../../shared/types/import")
const {
    LooksLikeMunicipalityCodeColumn, LooksLikePostalCodeColumn, MunicipalityCheckDigit, MunicipalityCodeKeySql, NormalizeMunicipalityCode,
    NormalizePostalCode, PostalCodeKeySql, LooksLikeSmallAreaCodeColumn, NormalizeSmallAreaCode, SmallAreaCodeKeySql,
} = await import("../../jp/shared/code_keys")
const { BuildScenarioPlan, IsAllowedScenarioUrl, ScenarioDownloads, ScenarioGeometryReferences } = await import("../../../../shared/ingest/scenarios")
const { ScenarioOf, Scenarios } = await import("../../../../shared/plugin/registry")
const { ApplySqlTemplate } = await import("../../../../shared/plugin/types")
const { GuessGeometry } = await import("../../../../shared/ingest/geometry_guess")
const { AddressInMunicipality, EMPTY_SRID_HINTS, SridCandidates, ScoreSridCandidates, SridCandidateKey } = await import("../../../../shared/ingest/srid")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { SetFetchTransport } = await import("@src/manager/ingest/safe_fetch")

const WRITER = "golden_c_writer"
const NOSEL = "golden_c_nosel"
const ROLES = [WRITER, NOSEL, "golden_c_owner"]

const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_c CASCADE;`
const SETUP_SQL = `
CREATE SCHEMA golden_c AUTHORIZATION golden_c_owner;
GRANT USAGE, CREATE ON SCHEMA golden_c TO ${WRITER}, ${NOSEL};
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`

type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }
const NOSEL_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: NOSEL }

// ------------------------------------------------------------------ calls (same shape as imports.ts)

type Part = { name: string, value?: string, filename?: string, content?: Buffer }
const multipart = (parts: Part[]) => {
    const boundary = "----kazamapgolden" + Math.random().toString(16).slice(2)
    const chunks: Buffer[] = []
    for (const p of parts) {
        const disposition = p.filename !== undefined
            ? `form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream`
            : `form-data; name="${p.name}"`
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`), p.content ?? Buffer.from(p.value ?? ""), Buffer.from("\r\n"))
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`))
    return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}
const call = async (service: "imports" | "tables" | "scenarios", method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}, data: unknown = {}) => {
    const def = (Services as any)[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString: {} }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}
const postImport = async (user: User, plan: unknown, file?: { name: string, content: Buffer }) => {
    const { body, contentType } = multipart([
        { name: "plan", value: JSON.stringify(plan) },
        ...(file ? [{ name: "file", filename: file.name, content: file.content }] : []),
    ])
    const stream = Readable.from([body])
    return call("imports", "post_index", user, [], {
        headers: { "content-type": contentType, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream), unpipe: stream.unpipe.bind(stream), resume: stream.resume.bind(stream),
    })
}
const settle = async (uid: string) => {
    for (let i = 0; i < 600; i++) {
        const res = await call("imports", "get_index", WRITER_USER, [uid])
        const r = res.body.rows[0]
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}

const tableUids = new Map<string, string>()
const tableUidName = (uid: string | null) => {
    if (uid === null) { return null }
    if (!tableUids.has(uid)) { tableUids.set(uid, `<table:${tableUids.size + 1}>`) }
    return tableUids.get(uid)!
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows

/** Reference data of GET /imports/targets (uid replaced by a number). */
const referencesOf = async (user: User) => {
    const refs = (await call("imports", "get_targets", user)).body.rows[0].references
    return Object.fromEntries(Object.entries(refs).map(([k, v]: [string, any]) => [k, { ...v, table_uid: tableUidName(v.table_uid) }]))
}

/** Runs one import and returns the result. */
const ingest = async (user: User, plan: unknown, file?: { name: string, content: Buffer }) => {
    const res = await postImport(user, plan, file)
    if (res.status !== 202) { return { accepted: { status: res.status, reason: res.body?.reason ?? null } } }
    const done = await settle(res.body.rows[0].import_id)
    return {
        status: done.status,
        row_count: done.row_count,
        error: done.error,
        source_name: done.source_name,
        table_uid: tableUidName(done.table_uid),
        summary: done.summary,
    }
}

/** The latest row of tables_info (uid, properties). */
const infoOf = async (schema: string, table: string) => {
    const [r] = await rows(`SELECT uid, type, properties, status FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = $1 AND table_name = $2`, [schema, table])
    return r ? { uid: tableUidName(r.uid), type: r.type, status: r.status, source: r.properties?.source ? { ...r.properties.source, imported_at: !!r.properties.source.imported_at } : null } : null
}

// ------------------------------------------------------------------ sample files (built with DuckDB)

const GEN = mkdtempSync(path.join(tmpdir(), "kazamap-golden-codejoin-fixtures-"))
const square = (x: number, y: number) => `POLYGON((${x} ${y}, ${x + 0.01} ${y}, ${x + 0.01} ${y + 0.01}, ${x} ${y + 0.01}, ${x} ${y}))`
// N03 attributes (2026 edition): N03_001 prefecture, N03_002 subprefecture, N03_003 county, N03_004 municipality, N03_005 ward of a designated city, N03_007 code
const N03_FEATURES: Record<string, [string, string | null, string | null, string, string | null, string, string][]> = {
    "13": [
        ["東京都", null, null, "千代田区", null, "13101", square(139.70, 35.60)],
        ["東京都", null, null, "千代田区", null, "13101", square(139.72, 35.60)], // enclave (becomes one row by dissolve)
        ["東京都", null, null, "中央区", null, "13102", square(139.71, 35.60)],
        ["東京都", null, null, "港区", null, "13103", square(139.70, 35.61)],
        // In the 2026 N03, unassigned areas carry a prefecture code (joining with 13000 must still cover the whole of Tokyo)
        ["東京都", null, null, "所属未定地", null, "13000", square(139.80, 35.50)],
    ],
    "01": [
        ["北海道", "石狩振興局", null, "札幌市", "中央区", "01101", square(141.30, 43.00)],
        ["北海道", "石狩振興局", null, "札幌市", "手稲区", "01110", square(141.31, 43.00)], // a ward whose first 4 digits differ from the city (0110)
        ["北海道", "渡島総合振興局", null, "函館市", null, "01202", square(140.70, 41.70)],
    ],
}
const { instance: genInstance, connection: duck } = await OpenIngestDuckDB()
const n03Zip = async (pref: string) => {
    const dir = path.join(GEN, `n03_${pref}`)
    mkdirSync(dir)
    const stem = `N03-20260101_${pref}`
    const values = N03_FEATURES[pref].map(f => `(${f.slice(0, 6).map(v => v === null ? "NULL" : `'${v}'`).join(", ")}, '${f[6]}')`).join(", ")
    await duck.run(`COPY (
        SELECT N03_001, N03_002, N03_003, N03_004, N03_005, N03_007, ST_GeomFromText(wkt) AS geom
        FROM (VALUES ${values}) AS t(N03_001, N03_002, N03_003, N03_004, N03_005, N03_007, wkt)
    ) TO '${path.join(dir, `${stem}.shp`)}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:6668', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    const files = Object.fromEntries(readdirSync(dir).sort().map(f => [f, new Uint8Array(readFileSync(path.join(dir, f)))]))
    // Like the real zip, it also contains GML, GeoJSON and metadata
    return Buffer.from(zipSync({ ...files, [`${stem}.xml`]: new TextEncoder().encode("<gml/>"), [`KS-META-${stem}.xml`]: new TextEncoder().encode("<meta/>") }))
}
const n03Zips: Record<string, Buffer> = { "13": await n03Zip("13"), "01": await n03Zip("01") }

// e-Stat small-area boundaries: KEY_CODE is 9 digits (town) or 11 digits (block). An enclave is split into rows with the same KEY_CODE (KIGO_E is E1, E2).
// Like the real one, r2ka<code>.shp is at the zip root and there is no .cpg (the real LDID is Shift_JIS; DuckDB's GDAL cannot write Shift_JIS, so the sample name is ASCII)
const SMALL_AREAS: Record<string, [string, string, string, number, string][]> = {
    "31": [
        ["312010010", "Higashi", "E1", 120, square(134.20, 35.50)],
        ["312010010", "Higashi", "E2", 0, square(134.22, 35.50)], // enclave (merged into one row when joining)
        ["31201002001", "Nishi 1", "E1", 80, square(134.20, 35.51)],
        ["31201002002", "Nishi 2", "E1", 60, square(134.21, 35.51)],
    ],
    "01": [
        ["011010010", "Asahigaoka", "E1", 40, square(141.30, 43.00)],
        ["01101002001", "Odori 1", "E1", 30, square(141.31, 43.00)],
    ],
}
const estatScenario = ScenarioOf("jp.estat.census2020_small_area")!
const smallAreaZip = async (pref: string) => {
    const dir = path.join(GEN, `r2ka_${pref}`)
    mkdirSync(dir)
    const values = SMALL_AREAS[pref].map(f => `('${f[0]}', '${f[1]}', '${f[2]}', ${f[3]}, '${f[4]}')`).join(", ")
    // Besides the columns whose values the sample decides, fixed values that match the types of the scenario columns (plan.columns)
    const fixed: Record<string, string> = { KEY_CODE: "KEY_CODE", S_NAME: "S_NAME", KIGO_E: "KIGO_E", JINKO: "JINKO", PREF: `'${pref}'`, CITY: "substr(KEY_CODE, 3, 3)", S_AREA: "rpad(substr(KEY_CODE, 6), 6, '0')" }
    const columns = estatScenario.plan!.columns!.map(c => `${fixed[c.source] ?? (c.type === "text" ? "'x'" : c.type === "integer" ? "1::INTEGER" : "1.5::DOUBLE")} AS ${c.source}`).join(", ")
    await duck.run(`COPY (
        SELECT ${columns}, ST_GeomFromText(wkt) AS geom
        FROM (VALUES ${values}) AS t(KEY_CODE, S_NAME, KIGO_E, JINKO, wkt)
    ) TO '${path.join(dir, `r2ka${pref}.shp`)}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:6668', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    const files = Object.fromEntries(readdirSync(dir).filter(f => !f.endsWith(".cpg")).sort().map(f => [f, new Uint8Array(readFileSync(path.join(dir, f)))]))
    return Buffer.from(zipSync(files))
}
const smallAreaZips: Record<string, Buffer> = { "31": await smallAreaZip("31"), "01": await smallAreaZip("01") }
duck.closeSync()
genInstance.closeSync()

// KEN_ALL (UTF-8, no header). 1009999 is a postal code spanning two wards (ST_Union when joining)
const kenAllRow = (code: string, postal: string, city: string, town: string) =>
    `${code},"${postal.slice(0, 3)}  ","${postal}","カナ","カナ","カナ","${code.startsWith("13") ? "東京都" : "北海道"}","${city}","${town}",0,0,0,0,0,0`
const KEN_ALL_CSV = [
    kenAllRow("01101", "0600000", "札幌市中央区", "以下に掲載がない場合"),
    kenAllRow("01101", "0640941", "札幌市中央区", "旭ケ丘"),
    kenAllRow("01110", "0060001", "札幌市手稲区", "手稲本町"),
    kenAllRow("13101", "1000001", "千代田区", "千代田"),
    kenAllRow("13101", "1009999", "千代田区", "（見本）"),
    kenAllRow("13102", "1009999", "中央区", "（見本）"),
].join("\r\n") + "\r\n"
const kenAllZip = Buffer.from(zipSync({ "utf_ken_all.csv": new TextEncoder().encode(KEN_ALL_CSV) }))

// ------------------------------------------------------------------ replacing fetch (nothing goes out)

const fetched: string[] = []
const N03_BASE = "https://nlftp.mlit.go.jp/ksj/gml/data/N03/N03-2026"
const KEN_ALL_URL = "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip"
const routes: Record<string, () => Response> = {
    [`${N03_BASE}/N03-20260101_13_GML.zip`]: () => new Response(new Uint8Array(n03Zips["13"]), { headers: { "content-length": String(n03Zips["13"].length) } }),
    [`${N03_BASE}/N03-20260101_01_GML.zip`]: () => new Response(new Uint8Array(n03Zips["01"])),
    // Nationwide: redirect to a host that is not allowed -> not fetched
    [`${N03_BASE}/N03-20260101_GML.zip`]: () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/n03.zip" } }),
    // A redirect to the same host is followed
    [KEN_ALL_URL]: () => new Response(null, { status: 301, headers: { location: "/service/search/zipcode/download/utf/zip/moved.zip" } }),
    ["https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/moved.zip"]: () => new Response(new Uint8Array(kenAllZip)),
}
// e-Stat statistics table (tbl<table>C<code>.txt; Shift_JIS, 2 header lines). Node has no Shift_JIS writer, so the table is built from the reader (TextDecoder).
const sjisTable = new Map<string, number[]>()
{
    const decoder = new TextDecoder("shift_jis", { fatal: true })
    for (let lead = 0x81; lead <= 0xfc; lead++) {
        if (lead >= 0xa0 && lead <= 0xdf) { continue }
        for (let trail = 0x40; trail <= 0xfc; trail++) {
            if (trail === 0x7f) { continue }
            try {
                const ch = decoder.decode(new Uint8Array([lead, trail]))
                if (ch.length === 1 && !sjisTable.has(ch)) { sjisTable.set(ch, [lead, trail]) }
            } catch { /* unassigned code point */ }
        }
    }
}
const sjis = (text: string) => new Uint8Array([...text].flatMap(ch => ch.charCodeAt(0) < 0x80 ? [ch.charCodeAt(0)] : sjisTable.get(ch)!))
const STAT_CSV = [
    "KEY_CODE,HYOSYO,CITYNAME,NAME,HTKSYORI,HTKSAKI,GASSAN,T001081001,T001081002,T001081003,T001081004",
    ",,,,,,,人口総数,男,女,世帯総数",
    "31201,1,鳥取市,,0,,,260,130,130,100",
    "312010010,2,鳥取市,東町,0,,,120,60,60,50",
    "312010020,3,鳥取市,西町,0,,,140,70,70,50",
    "31201002001,4,鳥取市,西町一丁目,0,,,80,40,40,30",
    "31201002002,4,鳥取市,西町二丁目,0,,,60,X,-,20",
].join("\r\n") + "\r\n"
const statZip = Buffer.from(zipSync({ "tblT001081C31.txt": sjis(STAT_CSV) }))
routes["https://www.e-stat.go.jp/gis/statmap-search/data?statsId=T001081&code=31&downloadType=2"] = () => new Response(new Uint8Array(statZip))
// e-Stat uses query-determined URLs (no extension in the path; if what was fetched is a zip it is handled as a zip)
for (const pref of Object.keys(smallAreaZips)) {
    routes[`https://www.e-stat.go.jp/gis/statmap-search/data?dlserveyId=A002005212020&code=${pref}&coordSys=1&format=shape&downloadType=5&datum=2011`] =
        () => new Response(new Uint8Array(smallAreaZips[pref]))
}
// A nonexistent code: e-Stat returns 200 with an empty zip (22 bytes). This must count as a fetch failure.
routes["https://www.e-stat.go.jp/gis/statmap-search/data?dlserveyId=A002005212020&code=31999&coordSys=1&format=shape&downloadType=5&datum=2011"] =
    () => new Response(new Uint8Array(zipSync({})))
let tooLarge = false
// HTTP to the outside replaces the single request in safe_fetch.ts (redirect and allowed-host checks stay real)
SetFetchTransport(async (input: URL) => {
    const url = String(input)
    fetched.push(url)
    if (tooLarge) { return new Response("x", { headers: { "content-length": String(MAX_UPLOAD_BYTES + 1) } }) }
    const route = routes[url]
    return route ? route() : new Response("not found", { status: 404 })
})

const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. Code keys (JS and PG SQL give the same values) ----
    const municipalityValues = [
        "13101", "131016", "131017", "1101", 1101, "011002", "11002", "11001", "01100", "13100", "13000", "13", "1", "99999", "48101",
        "１３１０１", " 13-101 ", "13101.0", 13101.0, "", null, "abc", "1310160",
    ]
    const postalValues = ["0600000", "060-0000", "〒064-0941", "６４０９４１", 640941, "100-0001", "1000001.0", "12345", "abc", ""]
    const keySql = async (template: string, values: unknown[]) =>
        (await rows(`SELECT ${ApplySqlTemplate(template, "v")} AS k FROM unnest($1::text[]) WITH ORDINALITY AS u(v, i) ORDER BY i`, [values.map(v => v === null ? null : String(v))])).map(r => r.k)
    const pgMuni = await keySql(MunicipalityCodeKeySql, municipalityValues)
    const pgPostal = await keySql(PostalCodeKeySql, postalValues)
    result["01 コードの鍵"] = {
        "検査数字（千代田区 13101 → 6・札幌市 01100 → 2）": [MunicipalityCheckDigit("13101"), MunicipalityCheckDigit("01100")],
        "自治体コード": municipalityValues.map((v, i) => ({ value: v, js: NormalizeMunicipalityCode(v as string), pg: pgMuni[i], same: NormalizeMunicipalityCode(v as string) === pgMuni[i] })),
        "郵便番号": postalValues.map((v, i) => ({ value: v, js: NormalizePostalCode(v as string), pg: pgPostal[i], same: NormalizePostalCode(v as string) === pgPostal[i] })),
        "列の推定": {
            "団体コード（6 桁）": LooksLikeMunicipalityCodeColumn("団体コード", ["131016", "131024"]),
            "市区町村コード（5 桁）": LooksLikeMunicipalityCodeColumn("市区町村コード", ["13101", "01100"]),
            "名前の無い 6 桁で検査数字が合う": LooksLikeMunicipalityCodeColumn("c", ["131016", "011002"]),
            "名前の無い 5 桁（人口かもしれない）": LooksLikeMunicipalityCodeColumn("c", ["13101", "13102"]),
            "名前の無い 6 桁で検査数字が合わない": LooksLikeMunicipalityCodeColumn("c", ["131017", "011003"]),
            "郵便番号（列名）": LooksLikePostalCodeColumn("郵便番号", ["1000001", "0600000"]),
            "zip（列名）": LooksLikePostalCodeColumn("zip", ["100-0001"]),
            "123-4567 の形（列名なし）": LooksLikePostalCodeColumn("c", ["100-0001", "〒060-0000"]),
            "7 桁の数字だけ（列名なし）": LooksLikePostalCodeColumn("c", ["1000001"]),
        },
        "ジオメトリの推定（座標の列が無い）": {
            "自治体コード": GuessGeometry([{ name: "名称", duckType: "VARCHAR", values: ["a"] }, { name: "団体コード", duckType: "VARCHAR", values: ["131016", "011002"] }]),
            "郵便番号": GuessGeometry([{ name: "郵便番号", duckType: "VARCHAR", values: ["100-0001", "060-0000"] }]),
            "列名の緯度経度が先": GuessGeometry([
                { name: "市区町村コード", duckType: "VARCHAR", values: ["13101"] },
                { name: "lat", duckType: "DOUBLE", values: ["35.68"] }, { name: "lon", duckType: "DOUBLE", values: ["139.76"] },
            ]),
        },
    }

    // ---- 1b. SRID scoring: the municipality of the address ----
    // When zone 9 and its XY swap (which lands in Saitama) tie, the one that falls into the address's municipality is ranked higher
    const plane9 = SridCandidates().find(c => c.srid === 6677 && !c.swap)!
    const plane9swap = SridCandidates().find(c => c.srid === 6677 && c.swap)!
    const stats = new Map([plane9, plane9swap].map(c => [SridCandidateKey(c), { n: 10, finite: 10, inRegion: 10, bbox: null }]))
    const ctx = { degreeValues: false, subdivisions: new Map([["東京都", 10]]), hints: EMPTY_SRID_HINTS, namedLonLat: false }
    const top = (r: ReturnType<typeof ScoreSridCandidates>) => r.ranked.filter(c => [6677].includes(c.srid)).map(c => ({ key: SridCandidateKey(c), score: Math.round(c.score * 1000) / 1000, reasons: c.reasons.map(x => x.kind) }))
    result["01b SRID の採点：住所の市区町村"] = {
        "住所の照合": {
            "千代田区丸の内（都道府県なし）": AddressInMunicipality("千代田区丸の内1-9-1", { municipality_name: "千代田区", ward_name: null }),
            "札幌市中央区（区まで）": AddressInMunicipality("北海道札幌市中央区北1条西2", { municipality_name: "札幌市", ward_name: "中央区" }),
            "札幌市手稲区（区が違う）": AddressInMunicipality("北海道札幌市中央区北1条西2", { municipality_name: "札幌市", ward_name: "手稲区" }),
            "ヶ と ケ": AddressInMunicipality("茨城県龍ケ崎市", { municipality_name: "龍ヶ崎市", ward_name: null }),
            "全角の空白": AddressInMunicipality("東京都　港区　芝公園", { municipality_name: "港区", ward_name: null }),
        },
        "市区町村なし（同点）": top(ScoreSridCandidates(stats, ctx)),
        "入れ替えなしが住所の市区町村に入る": top(ScoreSridCandidates(stats, { ...ctx, municipality: new Map([[SridCandidateKey(plane9), 0.9], [SridCandidateKey(plane9swap), 0]]) })),
        "ambiguous は変えない（地図で確かめる）": ScoreSridCandidates(stats, { ...ctx, municipality: new Map([[SridCandidateKey(plane9), 1]]) }).ambiguous,
    }

    // ---- 2. Scenarios ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true } : { ok: false, issues: r.issues.map(i => ({ path: i.path, reason: i.reason ?? i.code })) }
    }
    const n03 = ScenarioOf("jp.ksj.n03")!
    const kenAll = ScenarioOf("jp.japanpost.ken_all")!
    // If no range (prefecture) is chosen, scopes is empty (same as the web UI)
    const n03Plan = (prefectures: string[], replace = false, table = "jp_municipalities") =>
        BuildScenarioPlan(n03, { source: { type: "scenario", scopes: prefectures.length ? { pref: prefectures } : {} }, schema: "golden_c", table, replace })
    result["02 シナリオ"] = {
        "一覧": Scenarios().flatMap(p => p.plan ? [{ id: p.id, kind: p.provides?.reference, version: p.version, license: p.license, attribution: p.attribution, defaultTable: p.plan.defaultTable }] : []),
        "N03 の Plan": n03Plan(["13"]),
        "N03 の Plan の検証": validate(n03Plan(["13"])),
        "KEN_ALL の Plan の検証": validate(BuildScenarioPlan(kenAll, { source: { type: "scenario", scopes: {} }, schema: "golden_c", table: "jp_postal_codes", replace: false })),
        "ファイルを渡す（閉域網）": validate(BuildScenarioPlan(n03, { source: { type: "upload", filename: "N03-20260101_GML.zip", entry: "N03-20260101.shp" }, schema: "golden_c", table: "t", replace: false })),
        "取得する URL（全国）": ScenarioDownloads(n03, {}),
        "取得する URL（都道府県）": ScenarioDownloads(n03, { pref: ["13", "01"] }),
        "許可するホスト": {
            "国土数値情報": IsAllowedScenarioUrl(`${N03_BASE}/x.zip`),
            "http": IsAllowedScenarioUrl("http://nlftp.mlit.go.jp/x.zip"),
            "ポート": IsAllowedScenarioUrl("https://nlftp.mlit.go.jp:8443/x.zip"),
            "userinfo": IsAllowedScenarioUrl("https://a@nlftp.mlit.go.jp/x.zip"),
            "別のホスト": IsAllowedScenarioUrl("https://nlftp.mlit.go.jp.evil.example/x.zip"),
            "メタデータのアドレス": IsAllowedScenarioUrl("http://169.254.169.254/latest/meta-data/"),
        },
        "検証：scenario の無い自動取得": validate({ ...n03Plan([]), scenario: undefined }),
        "検証：scenario の無い入れ替え（フェーズ 11 から普通のテーブルも入れ替えられる）": validate({ ...n03Plan([]), source: { type: "upload", filename: "a.zip" }, scenario: undefined, target: { schema: "s", table: "t", if_exists: "replace" } }),
        "検証：dissolve は native だけ": validate({ ...n03Plan([]), geometry: { type: "none" } }),
        "検証：dissolve の by に無い列": validate({ ...n03Plan([]), dissolve: { by: ["N03_007"] } }),
        "検証：知らない都道府県コード": validate(n03Plan(["48"])),
    }

    // ---- 3. Importing reference data (auto fetch) ----
    const before = await referencesOf(WRITER_USER)
    const n03Import = await ingest(WRITER_USER, n03Plan(["13", "01"]))
    const kenImport = await ingest(WRITER_USER, BuildScenarioPlan(kenAll, { source: { type: "scenario", scopes: {} }, schema: "golden_c", table: "jp_postal_codes", replace: false }))
    const municipalities = await rows(`
        SELECT municipality_code, prefecture_name, subprefecture_name, municipality_name, ward_name,
               ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid, ST_NumGeometries(geom) AS parts, round((ST_Area(geom) * 1e4)::numeric, 3)::float8 AS area
        FROM golden_c.jp_municipalities ORDER BY municipality_code`)
    result["03 参照データの取り込み"] = {
        "取り込む前の targets": before,
        "N03（13・01 の 2 つの zip を UNION・コードごとに dissolve）": n03Import,
        "N03 の行": municipalities,
        "N03 の tables_info（出典）": await infoOf("golden_c", "jp_municipalities"),
        "KEN_ALL（同じホストへのリダイレクトをたどる・zip の中の CSV）": kenImport,
        "KEN_ALL の行": await rows(`SELECT municipality_code, postal_code, municipality_name, town_name, has_chome FROM golden_c.jp_postal_codes ORDER BY postal_code, municipality_code`),
        "取りに行った URL": fetched.splice(0),
        "取り込んだ後の targets": await referencesOf(WRITER_USER),
        "全国（許可していないホストへのリダイレクト → url_not_allowed）": await ingest(WRITER_USER, n03Plan([], false, "n03_all")),
        "取りに行った URL（全国）": fetched.splice(0),
    }
    tooLarge = true
    result["03 参照データの取り込み"] = {
        ...result["03 参照データの取り込み"] as object,
        "大きすぎる（Content-Length が上限を超える → fetch_failed）": await ingest(WRITER_USER, n03Plan(["13"], false, "n03_large")),
        "テーブルを残さない": (await rows(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_c' AND relname IN ('n03_all', 'n03_large')`)).length,
    }
    tooLarge = false
    fetched.splice(0)

    // ---- 4. code_join: municipality code ----
    const csv = (s: string) => ({ name: "data.csv", content: Buffer.from(s) })
    const joinPlan = (table: string, code: string, column = "code") => ({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" },
        target: { schema: "golden_c", table },
        columns: [{ source: column, name: column, type: "text" }, { source: "name", name: "name", type: "text" }],
        geometry: { type: "code_join", source: column, code },
    })
    const joined = async (table: string, column = "code") => rows(`
        SELECT ${column}, name, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid, ST_NumGeometries(geom) AS parts,
               round((ST_Area(geom) * 1e4)::numeric, 3)::float8 AS area
        FROM golden_c.${table} ORDER BY name`)
    const muniCsv = [
        "code,name",
        "13101,01 千代田区（5 桁）",
        "131016,02 千代田区（検査数字あり）",
        "131017,03 検査数字が合わない",
        "1101,04 先頭の 0 が落ちた札幌市中央区",
        "01100,05 札幌市（中央区＋手稲区）",
        "13100,06 東京都特別区部（131xx すべて）",
        "13000,07 東京都",
        "01000,08 北海道",
        "13999,09 境界の無いコード",
        "99999,10 都道府県でない",
        ",11 空",
        "１３１０３,12 全角",
        "13101,13 同じコードの 2 行目",
    ].join("\n") + "\n"
    const muniJoin = await ingest(WRITER_USER, joinPlan("muni_join", "municipality"), csv(muniCsv))
    result["04 code_join：自治体コード"] = {
        "取り込み": muniJoin,
        "行": await joined("muni_join"),
        "空間インデックス": (await rows(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'golden_c' AND tablename = 'muni_join' ORDER BY indexname`)).map(r => r.indexdef.replace(/_\w+_idx/, "_<idx>")),
        "一時テーブルを残さない（ユーザのスキーマに kz_ のテーブルが無い）": (await rows(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_c' AND relname LIKE 'kz%'`)).length,
    }

    // ---- 4b. Re-importing a code_join replacement: geometry columns do not count as columns that exist only in the table.
    // A table lowered to Polygon with one part only is rebuilt and passes even when replaced with rows of two parts (swap; it does not take the truncate path that keeps columns)
    await ingest(WRITER_USER, joinPlan("muni_replace", "municipality"), csv("code,name\n13101,千代田区\n"))
    const muniReplace = await ingest(WRITER_USER, { ...joinPlan("muni_replace", "municipality"), target: { schema: "golden_c", table: "muni_replace", if_exists: "replace" } }, csv("code,name\n01100,札幌市\n"))
    result["04b code_join の入れ替え"] = {
        "取り込み": { status: muniReplace.status, error: muniReplace.error, method: muniReplace.summary?.sync?.method ?? null, kept_columns: muniReplace.summary?.sync?.kept_columns ?? null },
        "行": await joined("muni_replace"),
    }

    // ---- 5. code_join: postal code ----
    const postalCsv = [
        "zip,name",
        "060-0000,01 札幌市中央区",
        "640941,02 先頭の 0 が落ちた（数値として読まれた）",
        "〒006-0001,03 手稲区",
        "100-9999,04 2 つの区にまたがる（ST_Union）",
        "999-9999,05 KEN_ALL に無い",
        "12345,06 郵便番号でない",
    ].join("\n") + "\n"
    const postalJoin = await ingest(WRITER_USER, joinPlan("postal_join", "postal", "zip"), csv(postalCsv))
    result["05 code_join：郵便番号"] = {
        "取り込み": postalJoin,
        "行": await joined("postal_join", "zip"),
    }

    // ---- 5b. Conversion to 4326, and Multi types with a single part ----
    const geomOf = async (table: string, column = "geom") => rows(`
        SELECT format_type(a.atttypid, a.atttypmod) AS type,
               (SELECT json_agg(ST_AsText(ST_SnapToGrid(${column}, 0.0001)) ORDER BY name) FROM golden_c.${table}) AS wkt
        FROM pg_attribute a WHERE a.attrelid = 'golden_c.${table}'::regclass AND a.attname = '${column}'`)
    const xyPlan = (table: string, transform: number | null) => ({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" }, target: { schema: "golden_c", table },
        geometry: { type: "xy", x: "x", y: "y", srid: 6677, transform_srid: transform },
    })
    // Plane rectangular zone 9 (near Tokyo Station)
    const xyCsv = csv("name,x,y\na,-5995.0,-35367.0\nb,abc,1\n")
    result["05b 変換・単数の型"] = {
        "xy 9 系 → 4326": { import: (await ingest(WRITER_USER, xyPlan("xy_4326", 4326), xyCsv)).summary?.geometry, ...((await geomOf("xy_4326"))[0]) },
        "xy 9 系（変換しない）": { import: (await ingest(WRITER_USER, xyPlan("xy_6677", null), xyCsv)).summary?.geometry },
        "WKT の MULTIPOLYGON がすべて 1 パート → Polygon": await ingest(WRITER_USER, {
            version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" }, target: { schema: "golden_c", table: "wkt_single" },
            geometry: { type: "wkt", source: "w", srid: 4326 },
        }, csv(`name,w\na,"MULTIPOLYGON(((0 0,1 0,1 1,0 0)))"\nb,"MULTIPOLYGON(((2 2,3 2,3 3,2 2)))"\n`)).then(r => r.summary?.geometry),
        "WKT の MULTIPOLYGON に 2 パートのものがある → MultiPolygon のまま": await ingest(WRITER_USER, {
            version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" }, target: { schema: "golden_c", table: "wkt_multi" },
            geometry: { type: "wkt", source: "w", srid: 4326 },
        }, csv(`name,w\na,"MULTIPOLYGON(((0 0,1 0,1 1,0 0)))"\nb,"MULTIPOLYGON(((2 2,3 2,3 3,2 2)),((5 5,6 5,6 6,5 5)))"\n`)).then(r => r.summary?.geometry),
        "code_join：すべて 1 パート → Polygon・4326 に変換": await ingest(WRITER_USER, { ...joinPlan("join_single", "municipality"), geometry: { type: "code_join", source: "code", code: "municipality", transform_srid: 4326 } },
            csv("code,name\n13102,a\n13103,b\n")).then(r => r.summary?.geometry),
        "code_join：飛び地がある → MultiPolygon": await ingest(WRITER_USER, joinPlan("join_multi", "municipality"), csv("code,name\n13101,a\n13102,b\n")).then(r => r.summary?.geometry),
        // Split by world grid square: the geometry is joined inside PG and then split. At the boundary of the 3rd-order mesh (45 s of longitude x 30 s of latitude; latitude 35.608333...)
        // the sample square splits into two. Chiyoda (enclave) gives 4 rows; a code that cannot be joined gives 1 row with no geometry
        "code_join：世界メッシュで分ける（PG の中で）": await (async () => {
            const r = await ingest(WRITER_USER, { ...joinPlan("join_split", "municipality"), split: { level: 3 } }, csv("code,name\n13101,a\n13102,b\n99999,c\n"))
            if (r.status !== "succeeded") { return r }
            return {
                summary: { status: r.status, error: r.error, columns: r.summary?.columns, geometry: r.summary?.geometry, null_geometry_rows: r.summary?.null_geometry_rows },
                rows: await rows(`SELECT code, name, world_mesh, src_no, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid,
                    round((ST_Area(geom) * 1e4)::numeric, 3)::float8 AS area FROM golden_c.join_split ORDER BY src_no, world_mesh`),
            }
        })(),
        "SRID を決める（native）では変換できない": ParseImportPlan({
            version: 1, kind: "table", format: "geojson", source: { type: "upload", filename: "a.geojson" }, target: { schema: "s", table: "t" },
            geometry: { type: "native", transform_srid: 3857 },
        }).ok,
    }

    // ---- 6. A role that cannot read the reference data (no join, nothing left behind) ----
    result["06 参照データを読めないロール"] = {
        "取り込み": await ingest(NOSEL_USER, joinPlan("nosel_join", "municipality"), csv("code,name\n13101,a\n")),
        "テーブルを残さない": (await rows(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_c' AND relname = 'nosel_join'`)).length,
        "targets（読めない）": (await referencesOf(NOSEL_USER))["jp.municipality"],
        "match（読めない → permission_denied）": await call("imports", "post_match", NOSEL_USER, [], {}, { kind: "municipality", values: ["13101"] }).then(r => ({ status: r.status, reason: r.body?.reason })),
    }

    // ---- 7. Replacement (TRUNCATE + COPY) ----
    const oidOf = async (table: string) => (await rows(`SELECT c.oid::int8 AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_c' AND relname = $1`, [table]))[0]?.oid ?? null
    await admin.query(`CREATE VIEW golden_c.muni_names AS SELECT municipality_code, municipality_name FROM golden_c.jp_municipalities`)
    const oidBefore = await oidOf("jp_municipalities")
    const infoBefore = await infoOf("golden_c", "jp_municipalities")
    const replacePlan = { ...n03Plan(["13"], true), scenario: { id: "jp.ksj.n03", version: "2027-01-01" } }
    const replaced = await ingest(WRITER_USER, replacePlan)
    result["07 入れ替え"] = {
        "同名のテーブルがある（入れ替えなし → table_exists）": await ingest(WRITER_USER, n03Plan(["13"])),
        "入れ替え（13 だけの新しいバージョン）": replaced,
        "OID が変わらない": oidBefore === await oidOf("jp_municipalities"),
        "tables_info の uid が変わらない": infoBefore?.uid === (await infoOf("golden_c", "jp_municipalities"))?.uid,
        "tables_info（バージョンが変わる）": await infoOf("golden_c", "jp_municipalities"),
        "行": await rows(`SELECT municipality_code, ST_NumGeometries(geom) AS parts FROM golden_c.jp_municipalities ORDER BY 1`),
        "依存する VIEW がそのまま読める": await rows(`SELECT count(*)::int AS n FROM golden_c.muni_names`),
        "シナリオで取り込んでいないテーブル（→ not_replaceable）": await ingest(WRITER_USER, n03Plan(["13"], true, "muni_join")),
    }
    // A table whose columns changed (the user added a column) is not replaced
    await admin.query(`ALTER TABLE golden_c.jp_municipalities ADD COLUMN note text`)
    ;(result["07 入れ替え"] as Record<string, unknown>)["列がそろっていない（→ not_replaceable。何も変えない）"] = {
        "取り込み": await ingest(WRITER_USER, n03Plan(["13", "01"], true)),
        "行の数": (await rows(`SELECT count(*)::int AS n FROM golden_c.jp_municipalities`))[0].n,
    }
    await admin.query(`ALTER TABLE golden_c.jp_municipalities DROP COLUMN note`)
    // Restore 01 for the later checks (the column was dropped, so attisdropped remains, but the name order is the same)
    await ingest(WRITER_USER, n03Plan(["13", "01"], true))
    fetched.splice(0)

    // ---- 8. Adding geometry later (code_join) ----
    await ingest(WRITER_USER, { ...joinPlan("later", "municipality"), geometry: { type: "none" } }, csv("code,name\n13101,a\n01100,b\n999,c\n"))
    const laterUid = (await rows(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_c' AND table_name = 'later'`))[0].uid
    const added = await call("tables", "post_index", WRITER_USER, [laterUid, "geometry"], {}, { geometry: { type: "code_join", source: "code", code: "municipality", column: "geom" } })
    result["08 後からジオメトリを追加"] = {
        "応答": { status: added.status, ...(added.status === 200 ? { ...added.body.rows[0], table_uid: tableUidName(added.body.rows[0].table_uid) } : { reason: added.body?.reason }) },
        "行": await joined("later"),
        "無い列": await call("tables", "post_index", WRITER_USER, [laterUid, "geometry"], {}, { geometry: { type: "code_join", source: "zzz", code: "municipality", column: "geom2" } })
            .then(r => ({ status: r.status, reason: r.body?.reason })),
    }

    // ---- 9. Join estimate and SRID scoring ----
    const match = (kind: string, values: unknown[]) => call("imports", "post_match", WRITER_USER, [], {}, { kind, values }).then(r => r.status === 200 ? r.body.rows[0] : { status: r.status, reason: r.body?.reason })
    const locate = (points: unknown) => call("imports", "post_locate", WRITER_USER, [], {}, { points }).then(r => r.status === 200 ? r.body.rows : { status: r.status, reason: r.body?.reason })
    result["09 結合の見込み・SRID の採点"] = {
        "match（自治体コード）": await match("municipality", ["13101", "131016", "01100", "13100", "13000", "13999", "13999", "abc", ""]),
        "match（郵便番号）": await match("postal", ["060-0000", "1009999", "9999999"]),
        // A code that exists today in a region missing from the reference data (only Tokyo and Hokkaido samples) (Naha): it is in the master
        "match（参照データにその地域が無い）": await match("municipality", ["47201", "13101"]),
        "match（kind が違う）": await match("mesh", ["1"]),
        "locate": await locate([[139.705, 35.605], [139.725, 35.605], [141.315, 43.005], [139.0, 35.0]]),
        "locate（形が違う）": await locate([[139.7]]),
    }

    // ---- 10. Census small areas (e-Stat KEY_CODE) ----
    const smallAreaValues = [
        "312010010", "31201002001", "31201", "11010010", 1101002001, "1101", "011010010", "481010010", "3120100", "３１２０１００１０", "312010010.0", " 31201-0010 ", "abc", "", null,
    ]
    const pgSmallArea = await keySql(SmallAreaCodeKeySql, smallAreaValues)
    const keyColumn = (name: string, values: string[]) => GuessGeometry([{ name: "NAME", duckType: "VARCHAR", values: values.map(() => "a") }, { name, duckType: "VARCHAR", values }])
    const smallAreaImport = await ingest(WRITER_USER, BuildScenarioPlan(estatScenario as Parameters<typeof BuildScenarioPlan>[0], {
        source: { type: "scenario", scopes: { pref: ["31", "01"] } }, schema: "golden_c", table: "jp_census2020_small_areas", replace: false,
    }))
    const smallAreaCsv = [
        "code,name",
        "312010010,01 9 桁（飛び地 → 2 パート）",
        "31201002001,02 11 桁",
        "31201,03 市区町村の合計の行（その市区町村の小地域の和）",
        "312010020,04 字丁目の合計の行（丁目の和）",
        "11010010,05 先頭の 0 が落ちた 9 桁",
        "1101002001,06 先頭の 0 が落ちた 11 桁",
        "481010010,07 都道府県でない",
        "3120100,08 桁が合わない",
        ",09 空",
        "31201002002,10 11 桁（丁目）",
        "31201009001,11 境界に無い 11 桁",
        "31999,12 境界に無い市区町村",
    ].join("\n") + "\n"
    const smallAreaJoin = await ingest(WRITER_USER, joinPlan("small_area_join", "jp.census2020_small_area"), csv(smallAreaCsv))
    // Statistics table scenario: if boundary reference data exists, attach polygons and import (geometryWithReference); otherwise no geometry
    const statScenario = ScenarioOf("jp.estat.census2020_population")!
    const statPlan = (table: string, references: string[]) => BuildScenarioPlan(statScenario, {
        source: { type: "scenario", scopes: { pref: ["31"] } }, schema: "golden_c", table, replace: false, references,
    })
    const apiStatGeometry = async (user: User) => {
        const res = await call("scenarios", "post_index", user, ["jp.estat.census2020_population", "plan"], {}, { source: { type: "scenario", scopes: { pref: ["31"] } }, schema: "golden_c", table: "x" })
        const body = typeof res.body === "string" ? JSON.parse(res.body) : res.body
        const plan = [body?.rows ?? body].flat()[0]
        return { status: res.status, geometry: plan?.geometry ?? null }
    }
    const statPlain = await ingest(WRITER_USER, statPlan("stat_plain", []))
    const statJoined = await ingest(WRITER_USER, statPlan("stat_joined", ["jp.census2020_small_area"]))
    result["10 国勢調査の小地域"] = {
        "コードの鍵": smallAreaValues.map((v, i) => ({ value: v, js: NormalizeSmallAreaCode(v as string), pg: pgSmallArea[i], same: NormalizeSmallAreaCode(v as string) === pgSmallArea[i] })),
        "列の推定": {
            "KEY_CODE（5・9・11 桁が混ざる）": LooksLikeSmallAreaCodeColumn("KEY_CODE", ["31201", "312010010", "31201002001"]),
            "KEY_CODE（5 桁だけ）": LooksLikeSmallAreaCodeColumn("KEY_CODE", ["31201", "31202"]),
            "列名なし": LooksLikeSmallAreaCodeColumn("c", ["312010010", "31201002001"]),
        },
        "ジオメトリの推定（同じ KEY_CODE の名前のメッシュ統計と見分ける）": {
            "小地域（鳥取県）": keyColumn("KEY_CODE", ["31201", "312010010", "31201002001"]),
            "小地域（沖縄県。先頭 2 桁がメッシュの範囲と重なる）": keyColumn("KEY_CODE", ["47301", "473010010", "47301002001", "47301002002"]),
            "小地域（11 桁だけ。先頭 2 桁がメッシュの範囲と重なる）": keyColumn("KEY_CODE", ["46304001001", "46304001002", "46304002001"]),
            "メッシュ統計（3 次メッシュ）": keyColumn("KEY_CODE", ["53394511", "53394512"]),
            "メッシュ統計（沖縄県の 1/2 メッシュ。先頭 2 桁が都道府県の範囲と重なる）": keyColumn("KEY_CODE", ["392725541", "392725542", "392725543"]),
        },
        "境界の取り込み（都道府県ごとの zip を UNION。dissolve しない）": smallAreaImport,
        "境界の行": await rows(`SELECT key_code, town_name, kigo_e, population, ST_SRID(geom) AS srid FROM golden_c.jp_census2020_small_areas ORDER BY key_code, kigo_e`),
        "境界の索引": (await rows(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'golden_c' AND tablename = 'jp_census2020_small_areas' ORDER BY indexname`)).map(r => r.indexdef.replace(/_\w+_idx/, "_<idx>")),
        "targets": (await referencesOf(WRITER_USER))["jp.census2020_small_area"],
        "code_join": smallAreaJoin,
        "行": await joined("small_area_join"),
        "match（一致・その鍵で始まる行がある・無い）": await match("jp.census2020_small_area", ["312010010", "31201", "312010020", "11010010", "31999", "31201009001", "abc"]),
        // The rule that merges prefecture codes (PP000) applies only to N03-shaped boundaries (the estimate used to count them as joinable)
        "match（都道府県のコード 31000・47000 は結べない）": await match("jp.census2020_small_area", ["31000", "47000", "31201"]),
        "統計の表のシナリオ": {
            "要る参照データ": ScenarioGeometryReferences(statScenario),
            "参照データなしの Plan のジオメトリ": statPlan("x", []).geometry,
            "参照データありの Plan のジオメトリ": statPlan("x", ["jp.census2020_small_area"]).geometry,
            // POST /scenarios/:id/plan uses code_join only when the effective role can read the reference data
            "API の Plan のジオメトリ（参照データを読めるロール）": await apiStatGeometry(WRITER_USER),
            "API の Plan のジオメトリ（参照データを読めないロール）": await apiStatGeometry(NOSEL_USER),
            "参照データなしで取り込み": { status: statPlain.status, error: statPlain.error, row_count: statPlain.row_count, geometry: statPlain.summary?.geometry ?? null },
            "参照データありで取り込み": { status: statJoined.status, error: statJoined.error, row_count: statJoined.row_count, geometry: statJoined.summary?.geometry ?? null, code_join: statJoined.summary?.code_join ?? null },
            "行": await rows(`
                SELECT key_code, hyosyo, municipality_name, town_name, population, male, female, households,
                       ST_NumGeometries(geom) AS parts, round((ST_Area(geom) * 1e4)::numeric, 3)::float8 AS area
                FROM golden_c.stat_joined ORDER BY key_code`),
        },
    }

    // ---- 11. e-Stat municipality candidates (region master jp.area as of 2020-10-01) ----
    const cityScope = await call("scenarios", "get_index", WRITER_USER, ["jp.estat.census2020_small_area", "scopes", "city"])
    const cities = (cityScope.status === 200 ? cityScope.body.rows : []) as { value: string, label: string, labels?: Record<string, string>, parents?: string[] }[]
    const cityOf = (code: string) => cities.find(c => c.value === code) ?? null
    const emptyZip = await ingest(WRITER_USER, BuildScenarioPlan(estatScenario as Parameters<typeof BuildScenarioPlan>[0], {
        source: { type: "scenario", scopes: { city: ["31999"] } }, schema: "golden_c", table: "empty_zip", replace: false,
    }))
    result["11 e-Stat の市区町村の候補（地域のマスター）"] = {
        "status": cityScope.status,
        "件数（市区町村と政令市の区）": cities.length,
        "鳥取市": cityOf("31201"),
        "浜松市（政令市そのもの）": cityOf("22130"),
        "浜松市の旧区（中区。2024 年に廃止）": cityOf("22131"),
        "浜松市の新しい区（中央区。2024 年から）は出ない": cityOf("22138"),
        "鳥取県で絞った件数（祖先に 31）": cities.filter(c => c.parents?.includes("31")).length,
        "静岡県で絞ると浜松市の旧区も入る": cities.filter(c => c.parents?.includes("22")).some(c => c.value === "22131"),
        "値の順": cities.every((c, i) => i === 0 || cities[i - 1].value < c.value),
        "北方領土の 6 村は出ない（exclude）": cities.filter(c => c.value >= "01695" && c.value <= "01700").length,
        "ABR の地番の候補（6 桁の lg_code・現存）": await call("scenarios", "get_index", WRITER_USER, ["jp.abr.parcel", "scopes", "city"]).then(r => {
            const list = (r.status === 200 ? r.body.rows : []) as { value: string, label: string }[]
            return { status: r.status, count: list.length, "米子市": list.find(c => c.value === "312029") ?? null, "浜松市中央区": list.find(c => c.value === "221384") ?? null }
        }),
        // bbox of the range of a fixed list (prefectures of National Land Numerical Information)
        "都道府県の範囲の bbox（PREF_SCOPE の bbox）": await call("scenarios", "get_index", WRITER_USER, ["jp.ksj.n03", "scopes", "pref"]).then(r => {
            const list = (r.status === 200 ? r.body.rows : []) as { value: string, bbox?: number[] }[]
            return { status: r.status, count: list.length, "bbox のある件数": list.filter(v => v.bbox?.length === 4).length, "静岡県": list.find(v => v.value === "22") ?? null }
        }),
        "中身の無い zip は取得の失敗": { status: emptyZip.status, error: emptyZip.error },
    }

    // ---- 12. Without boundary reference data, join with the simplified shapes of the region master ----
    // Temporarily rename the N03 table to simulate "no reference data" (import.reference in app.yaml stays). KEN_ALL exists
    await admin.query("ALTER TABLE golden_c.jp_municipalities RENAME TO jp_municipalities_away")
    // The master version and sha256 change when the data is rebuilt, so golden keeps only their presence
    const masterMeta = (m: Record<string, unknown> | null | undefined) => m ? { ...m, pack_version: !!m.pack_version, sha256: typeof m.sha256 === "string" && /^[0-9a-f]{64}$/.test(m.sha256) } : null
    // Whether the joined shape equals the shape of the same master code (first 5 of the 6 ABR digits) in the version that contains the as_of day (else the nearest version by date),
    // or the newest version when as_of is absent (looked up with a differently written SQL)
    const masterJoined = async (table: string, column: string, codeOf: string, asOf: string | null = null) => rows(`
        SELECT t.${column} AS value, t.name, ST_GeometryType(t.geom) AS type, ST_SRID(t.geom) AS srid,
               m.valid_to::text AS master_valid_to, CASE WHEN t.geom IS NULL THEN NULL ELSE ST_Equals(t.geom, m.geom) END AS same_as_master
        FROM golden_c.${table} AS t
        LEFT JOIN LATERAL (
            SELECT CASE WHEN count(*) = 1 THEN (array_agg(x.valid_to))[1] END AS valid_to, ST_Union(x.geom) AS geom
            FROM (SELECT DISTINCT ON (left(r.extra ->> 'lg_code', 5)) r.valid_to, r.geom
                  FROM ${SYSTEM_SCHEMA}.region_masters AS r
                  WHERE r.master_id = 'jp.area' AND r.geom IS NOT NULL AND left(r.extra ->> 'lg_code', 5) IN (${codeOf})
                  ORDER BY left(r.extra ->> 'lg_code', 5),
                           ${asOf ? `daterange(r.valid_from, r.valid_to) @> '${asOf}'::date DESC,
                           least(abs(CASE WHEN r.valid_from = '-infinity' THEN 1e9 ELSE r.valid_from - '${asOf}'::date END),
                                 abs(CASE WHEN r.valid_to = 'infinity' THEN 1e9 ELSE '${asOf}'::date - r.valid_to + 1 END)),` : ""}
                           r.valid_to DESC) AS x
        ) AS m ON true
        ORDER BY t.name`)
    const masterCsv = [
        "code,name",
        "13101,01 千代田区",
        "131016,02 千代田区（検査数字あり）",
        "01100,03 札幌市（政令市そのものの形）",
        "13000,04 東京都（都道府県の形）",
        "22131,05 浜松市の旧中区（2024 年に廃止。2023 年の N03 の形）",
        "22138,06 浜松市の中央区（2024 年から）",
        "13999,07 マスターに無いコード",
        "99999,08 都道府県でない",
    ].join("\n") + "\n"
    const masterJoin = await ingest(WRITER_USER, joinPlan("master_join", "municipality"), csv(masterCsv))
    const masterPostal = await ingest(WRITER_USER, joinPlan("master_postal", "postal", "zip"), csv("zip,name\n060-0000,01 札幌市中央区\n100-9999,02 2 つの区にまたがる\n999-9999,03 KEN_ALL に無い\n"))
    await ingest(WRITER_USER, { ...joinPlan("master_later", "municipality"), geometry: { type: "none" } }, csv("code,name\n13101,a\n13999,b\n"))
    const masterLaterUid = (await rows(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_c' AND table_name = 'master_later'`))[0].uid
    const masterAdded = await call("tables", "post_index", WRITER_USER, [masterLaterUid, "geometry"], {}, { geometry: { type: "code_join", source: "code", code: "municipality", column: "geom" } })
    // Time point (as_of of the Plan): Naka ward gets the version of that day (2023 N03 shape); Chuo ward (from 2024) gets the nearest version. The designated city Hamamatsu itself has no shape in the 2010-2024 versions
    // (the city itself is not taken from the 2023 N03), so the nearest version = the current one
    const asOfPlan = { ...joinPlan("master_as_of", "municipality"), geometry: { type: "code_join", source: "code", code: "municipality", as_of: "2020-10-01" } }
    const masterAsOf = await ingest(WRITER_USER, asOfPlan, csv("code,name\n22130,01 浜松市\n22131,02 中区\n22138,03 中央区\n13101,04 千代田区\n"))
    const propertiesOf = async (table: string) => (await rows(`SELECT properties FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_c' AND table_name = $1`, [table]))[0]?.properties ?? null
    const masterSection: Record<string, unknown> = {
        "取り込み": { status: masterJoin.status, error: masterJoin.error, geometry: masterJoin.summary?.geometry, null_geometry_rows: masterJoin.summary?.null_geometry_rows,
            code_join: masterJoin.summary?.code_join && { ...masterJoin.summary.code_join, master: masterMeta(masterJoin.summary.code_join.master) } },
        "行": await masterJoined("master_join", "code", "t.code, lpad(left(t.code, 5), 5, '0')"),
        "properties.code_join_master": masterMeta((await propertiesOf("master_join"))?.code_join_master),
        "時点 as_of 2020-10-01": {
            status: masterAsOf.status, error: masterAsOf.error, master: masterMeta(masterAsOf.summary?.code_join?.master),
            "行": await masterJoined("master_as_of", "code", "t.code", "2020-10-01"),
            "浜松市は形の無いバージョンなので今のバージョンと同じ形": (await rows(`SELECT ST_Equals(a.geom, m.geom) AS same FROM golden_c.master_as_of a,
                (SELECT geom FROM ${SYSTEM_SCHEMA}.region_masters WHERE master_id = 'jp.area' AND level = 'municipality' AND code = '22130' AND valid_to = 'infinity') m
                WHERE a.code = '22130'`))[0]?.same ?? null,
            "検証：日付でない as_of": validate({ ...asOfPlan, geometry: { ...asOfPlan.geometry, as_of: "2020-13-01" } }),
        },
        "郵便番号（KEN_ALL の自治体コードの形の和）": {
            status: masterPostal.status, error: masterPostal.error, master: masterMeta(masterPostal.summary?.code_join?.master), unmatched_keys: masterPostal.summary?.code_join?.unmatched_keys,
            "行": await masterJoined("master_postal", "zip", "SELECT pc.municipality_code FROM golden_c.jp_postal_codes pc WHERE pc.postal_code = replace(t.zip, '-', '')"),
        },
        "後からジオメトリを追加": masterAdded.status === 200
            ? {
                status: 200, geom_type: masterAdded.body.rows[0].geom_type, srid: masterAdded.body.rows[0].srid, null_geometry_rows: masterAdded.body.rows[0].null_geometry_rows,
                code_join_master: masterMeta(masterAdded.body.rows[0].code_join_master),
                "properties.code_join_master（判断 4-G）": masterMeta((await propertiesOf("master_later"))?.code_join_master),
            }
            : { status: masterAdded.status, reason: masterAdded.body?.reason },
        // States: Naka ward is joined with its pre-abolition shape (abolished_keys); 13999 is not in the master (unknown)
        "match（自治体コード）": await match("municipality", ["13101", "22131", "22138", "13999", "abc"]).then(m => ({ ...m, master: masterMeta(m.master) })),
        "match（郵便番号）": await match("postal", ["060-0000", "1009999", "9999999"]).then(m => ({ ...m, master: masterMeta(m.master) })),
        // SRID scoring uses the current shapes of the master (same points as locate in section 7; designated cities down to wards; sea is null)
        "targets（N03 が無い → master）": (await referencesOf(WRITER_USER))["jp.municipality"],
        "locate（マスターの現存の形）": await locate([[139.705, 35.605], [139.725, 35.605], [141.315, 43.005], [139.0, 35.0], [137.726, 34.711]]),
        "一時テーブルを残さない": (await rows(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_c' AND relname LIKE 'kz%'`)).length,
    }
    await admin.query("ALTER TABLE golden_c.jp_municipalities_away RENAME TO jp_municipalities")
    // Restoring N03 and replacing makes code_join_master in properties go away
    const masterReplaced = await ingest(WRITER_USER, { ...joinPlan("master_join", "municipality"), target: { schema: "golden_c", table: "master_join", if_exists: "replace" } }, csv("code,name\n13101,千代田区\n"))
    // State in the master of keys that N03 cannot join (abolished Naka ward, 13999 which the master lacks)
    masterSection["match（N03 があるとき・結べない鍵の状態）"] = await match("municipality", ["22131", "13999", "13101"])
    masterSection["N03 を戻して入れ替え（code_join_master が外れる）"] = {
        status: masterReplaced.status, method: masterReplaced.summary?.sync?.method ?? null, master: masterReplaced.summary?.code_join?.master ?? null,
        "properties.code_join_master": (await propertiesOf("master_join"))?.code_join_master ?? null,
    }
    result["12 境界の参照データが無いときは地域のマスターで結ぶ"] = masterSection
} finally {
    await CloseIngestQueue().catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
