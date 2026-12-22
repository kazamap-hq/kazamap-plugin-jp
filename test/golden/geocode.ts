// Golden test for geocoding (geocode).
//
// - Address comparison form and kanji numerals (the jp pack's plugins/all_jp/jp/shared/geocode.ts)
// - ABR scenarios (jp.abr.* in the jp pack's plugins/all_jp/jp/shared/scenarios.ts): Plan, URLs to fetch, and no route to pass a file
// - Auto fetch: fetch is replaced and returns zips of a small ABR modeled on Tottori Prefecture (town/street, block, residence and position reference) (nothing goes out to the network).
//   Imported by joining the base and the position reference (municipality rows are joined with machiaza_id left NULL)
// - geocode on import: town/street only (stops at town/street precision) -> adding block and residence (down to the number). Precision, matched addresses, points, aggregates, conversion to 4326
// - Lot numbers (an optional route; choose a municipality to fetch), GET /scenarios/:id/scopes/:scope (replaces GET /imports/cities)
// - The list of unmatched addresses (not stored in the DB; a CSV in the report store. GET /imports/unmatched/:id)
// - POST /imports/geocode (sample), adding geometry later (geocode), and no reference data / a role that cannot read it
//
//   cd api && npx tsx ../plugins/all_jp/test/golden/geocode.ts
//
// Redis is db 15 of redis-app (localhost:6380). Creates and drops schema golden_g.

import "../../../../api/test/golden/deps/ansuko-prototype"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { zipSync } from "../../../../api/test/golden/deps/fflate"
import * as yaml from "../../../../api/test/golden/deps/js-yaml"
import pg from "../../../../api/test/golden/deps/pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "geocode.golden.json")

setupConfig({ import: { max_upload_bytes: 4 * 1024 * 1024, concurrency: 1, default_schema: "golden_g" } })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-geocode-"))
process.env.IMPORT_REPORT_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-geocode-reports-"))

const { Services } = await import("@src/service/index")
// Name search is currently disabled (a future feature). The implementation is guarded by golden, so enable it only here and run
const { SetNameSearchEnabled } = await import("@src/manager/geocode_search")
SetNameSearchEnabled(true)
const { Close } = await import("../../../../shared/helpers/db")
const { ParseImportPlan } = await import("../../../../shared/types/import")
const { AddressKey, KanjiToNumber } = await import("../../jp/shared/geocode")
const { BuildScenarioPlan, IsAllowedScenarioUrl, ScenarioDownloads } = await import("../../../../shared/ingest/scenarios")
const { ScenarioOf } = await import("../../../../shared/plugin/registry")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { SetFetchTransport } = await import("@src/manager/ingest/safe_fetch")

const WRITER = "golden_g_writer"
const NOSEL = "golden_g_nosel"
const ROLES = [WRITER, NOSEL, "golden_g_owner"]

const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_g CASCADE;`
const SETUP_SQL = `
CREATE SCHEMA golden_g AUTHORIZATION golden_g_owner;
GRANT USAGE, CREATE ON SCHEMA golden_g TO ${WRITER}, ${NOSEL};
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`

type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }
const NOSEL_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: NOSEL }
/** Another user (cannot see the list of unmatched addresses). */
const OTHER_USER: User = { uid: "GOLD-TEST-USER-0002", role: "user", pgRole: WRITER }

// ------------------------------------------------------------------ calls (same shape as code_join.ts)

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
const call = async (service: "imports" | "tables" | "scenarios" | "geocode", method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}, data: unknown = {}, queryString: Record<string, string> = {}) => {
    const def = (Services as any)[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString }, { headers: {}, ...event, userInfo: { user } })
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
const ingest = async (user: User, plan: unknown, file?: { name: string, content: Buffer }) => {
    const res = await postImport(user, plan, file)
    if (res.status !== 202) { return { accepted: { status: res.status, reason: res.body?.reason ?? null } } }
    const done = await settle(res.body.rows[0].import_id)
    return { import_id: done.uid as string, status: done.status, row_count: done.row_count, error: done.error, summary: done.summary ? { ...done.summary, live_uid: undefined } : null }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows

// ------------------------------------------------------------------ sample ABR (small, modeled on Tottori Prefecture; columns are a subset of the real ones)

const csvOf = (header: string[], data: (string | null)[][]) => [header.join(","), ...data.map(r => r.map(v => v ?? "").join(","))].join("\r\n") + "\r\n"
const zipOf = (entry: string, text: string) => Buffer.from(zipSync({ [entry]: new TextEncoder().encode(text) }))

const PREF = csvOf(["lg_code", "pref", "pref_kana", "efct_date", "ablt_date"], [
    ["310000", "鳥取県", "トットリケン", "1947-04-17", null],
    ["130001", "東京都", "トウキョウト", "1947-04-17", null],
    ["340006", "広島県", "ヒロシマケン", "1947-04-17", null],
])
const PREF_POS = csvOf(["lg_code", "rep_lon", "rep_lat", "rep_srid"], [
    ["310000", "134.2381", "35.5036", "EPSG:6668"], ["130001", "139.6917", "35.6895", "EPSG:6668"], ["340006", "132.4594", "34.3965", "EPSG:6668"],
])
const CITY = csvOf(["lg_code", "pref", "county", "city", "ward", "efct_date", "ablt_date"], [
    ["312011", "鳥取県", null, "鳥取市", null, "1947-04-17", null],
    ["312029", "鳥取県", null, "米子市", null, "1947-04-17", null],
    ["132063", "東京都", null, "府中市", null, "1954-04-01", null],
    ["342084", "広島県", null, "府中市", null, "1954-03-31", null],
])
const CITY_POS = csvOf(["lg_code", "rep_lon", "rep_lat", "rep_srid"], [
    ["312011", "134.2353", "35.5011", "EPSG:6668"], ["312029", "133.3311", "35.4281", "EPSG:6668"],
    ["132063", "139.4775", "35.6689", "EPSG:6668"], ["342084", "133.2363", "34.5683", "EPSG:6668"],
])
const TOWN_HEADER = ["lg_code", "machiaza_id", "machiaza_type", "pref", "county", "city", "ward", "oaza_cho", "chome", "chome_number", "koaza", "rsdt_addr_flg", "efct_date", "ablt_date"]
// Reading columns (for the search box's reading search). In the sample only Omokage has a reading and the rest are empty (some rows are empty because the source is municipal material)
const TOWN_KANA_HEADER = ["city_kana", "ward_kana", "oaza_cho_kana", "chome_kana", "koaza_kana"]
const withKana = (rows: (string | null)[][]) => rows.map(r => [...r, r[7] === "面影" ? "トットリシ" : null, null, r[7] === "面影" ? "オモカゲ" : null, r[7] === "面影" ? (r[9] === "1" ? "イッチョウメ" : "ニチョウメ") : null, null])
const TOWN = csvOf([...TOWN_HEADER, ...TOWN_KANA_HEADER], withKana([
    ["312011", "0055001", "2", "鳥取県", null, "鳥取市", null, "面影", "一丁目", "1", null, "1", "1947-04-17", null],
    ["312011", "0055002", "2", "鳥取県", null, "鳥取市", null, "面影", "二丁目", "2", null, "1", "1947-04-17", null],
    ["312011", "0313001", "2", "鳥取県", null, "鳥取市", null, "東町", "一丁目", "1", null, "0", "1947-04-17", null], // no position reference
    ["312011", "0077000", "1", "鳥取県", null, "鳥取市", null, "髙島", null, null, null, "0", "1947-04-17", null], // variant character
    ["312011", "0099000", "1", "鳥取県", null, "鳥取市", null, "旧町", null, null, null, "0", "1947-04-17", "2000-01-01"], // abolished
    ["312011", "0099001", "1", "鳥取県", null, "鳥取市", null, "旧町", null, null, null, "0", "2000-01-01", null],
    ["312029", "0001000", "1", "鳥取県", null, "米子市", null, "青木", null, null, null, "0", "1947-04-17", null],
    ["312029", "0003000", "1", "鳥取県", null, "米子市", null, "彦名町", null, null, null, "0", "1947-04-17", null],
    ["312029", "0003001", "3", "鳥取県", null, "米子市", null, "彦名町", null, null, "中組", "0", "1947-04-17", null],
    ["312029", "0003002", "3", "鳥取県", null, "米子市", null, "彦名町", null, null, "上組", "0", "1947-04-17", null], // a koaza without position reference (most koaza in ABR)
]))
const TOWN_POS = csvOf(["lg_code", "machiaza_id", "rsdt_addr_flg", "rep_lon", "rep_lat", "rep_srid"], [
    ["312011", "0055001", "1", "134.2000", "35.5000", "EPSG:6668"],
    ["312011", "0055002", "1", "134.2100", "35.5100", "EPSG:6668"],
    ["312011", "0077000", "0", "134.1000", "35.4000", "EPSG:6668"],
    ["312011", "0099000", "0", "134.9000", "35.9000", "EPSG:6668"],
    ["312011", "0099001", "0", "134.3000", "35.3000", "EPSG:6668"],
    ["312029", "0001000", "0", "133.3000", "35.4000", "EPSG:6668"],
    ["312029", "0003000", "0", "133.2000", "35.4500", "EPSG:6668"],
    ["312029", "0003001", "0", "133.2100", "35.4600", "EPSG:6668"],
])
const BLOCK = csvOf(["lg_code", "machiaza_id", "blk_id", "city", "ward", "oaza_cho", "chome", "koaza", "blk_num", "efct_date", "ablt_date"], [
    ["312011", "0055001", "002", "鳥取市", null, "面影", "一丁目", null, "2", "1947-04-17", null],
])
// Some position references of blocks are JGD2000 (EPSG:4612). Read them as 6668
const BLOCK_POS = csvOf(["lg_code", "machiaza_id", "blk_id", "rep_lon", "rep_lat", "rep_srid"], [
    // A block split by roads has two representative points (347 keys in the real Tottori). Average them into one row (do not multiply the base rows)
    ["312011", "0055001", "002", "134.2010", "35.5010", "EPSG:4612"],
    ["312011", "0055001", "002", "134.2030", "35.5030", "EPSG:4612"],
])
const RESIDENCE = csvOf(["lg_code", "machiaza_id", "blk_id", "rsdt_id", "rsdt2_id", "blk_num", "rsdt_num", "rsdt_num2", "efct_date", "ablt_date"], [
    ["312011", "0055001", "002", "003", null, "2", "3", null, "1947-04-17", null],
    ["312011", "0055001", "002", "005", "001", "2", "5", "1", "1947-04-17", null],
])
const RESIDENCE_POS = csvOf(["lg_code", "machiaza_id", "blk_id", "rsdt_id", "rsdt2_id", "rep_lon", "rep_lat", "rep_srid"], [
    ["312011", "0055001", "002", "003", null, "134.2023", "35.5023", "EPSG:6668"],
    ["312011", "0055001", "002", "005", "001", "134.2025", "35.5025", "EPSG:6668"],
])

// Lot numbers (only Yonago). Aoki 123 (no branch number), 123-4, 123-4-5. Representative points exist for only some lots (about a quarter in the real data too)
const PARCEL = csvOf(["lg_code", "machiaza_id", "prc_id", "city", "oaza_cho", "prc_num1", "prc_num2", "prc_num3", "efct_date", "ablt_date"], [
    ["312029", "0001000", "001230000000000", "米子市", "青木", "123", null, null, "1947-04-17", null],
    ["312029", "0001000", "001230000400000", "米子市", "青木", "123", "4", null, "1947-04-17", null],
    ["312029", "0001000", "001230000400005", "米子市", "青木", "123", "4", "5", "1947-04-17", null],
    ["312029", "0001000", "009990000000000", "米子市", "青木", "999", null, null, "1947-04-17", null], // no representative point
])
const PARCEL_POS = csvOf(["lg_code", "machiaza_id", "prc_id", "rep_lon", "rep_lat", "rep_srid"], [
    ["312029", "0001000", "001230000000000", "133.3010", "35.4010", "EPSG:6668"],
    ["312029", "0001000", "001230000400000", "133.3020", "35.4020", "EPSG:6668"],
    ["312029", "0001000", "001230000400005", "133.3030", "35.4030", "EPSG:6668"],
])

const ABR = "https://data.address-br.digital.go.jp"
const files: Record<string, [string, string]> = {
    "mt_town/pref/mt_town_pref31": ["mt_town_pref31.csv", TOWN],
    "mt_town_pos/pref/mt_town_pos_pref31": ["mt_town_pos_pref31.csv", TOWN_POS],
    "mt_city/mt_city_all": ["mt_city_all.csv", CITY],
    "mt_city_pos/mt_city_pos_all": ["mt_city_pos_all.csv", CITY_POS],
    "mt_pref/mt_pref_all": ["mt_pref_all.csv", PREF],
    "mt_pref_pos/mt_pref_pos_all": ["mt_pref_pos_all.csv", PREF_POS],
    "mt_rsdtdsp_blk/pref/mt_rsdtdsp_blk_pref31": ["mt_rsdtdsp_blk_pref31.csv", BLOCK],
    "mt_rsdtdsp_blk_pos/pref/mt_rsdtdsp_blk_pos_pref31": ["mt_rsdtdsp_blk_pos_pref31.csv", BLOCK_POS],
    "mt_rsdtdsp_rsdt/pref/mt_rsdtdsp_rsdt_pref31": ["mt_rsdtdsp_rsdt_pref31.csv", RESIDENCE],
    "mt_rsdtdsp_rsdt_pos/pref/mt_rsdtdsp_rsdt_pos_pref31": ["mt_rsdtdsp_rsdt_pos_pref31.csv", RESIDENCE_POS],
    "mt_parcel/city/mt_parcel_city312029": ["mt_parcel_city312029.csv", PARCEL],
    "mt_parcel_pos/city/mt_parcel_pos_city312029": ["mt_parcel_pos_city312029.csv", PARCEL_POS],
}
const routes = new Map(Object.entries(files).map(([p, [entry, text]]) => [`${ABR}/${p}.csv.zip`, zipOf(entry, text)]))
const fetched: string[] = []
SetFetchTransport(async (input: URL) => {
    const url = String(input)
    fetched.push(url.replace(ABR, ""))
    const body = routes.get(url)
    return body ? new Response(new Uint8Array(body)) : new Response("not found", { status: 404 })
})

const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. Comparison form ----
    result["01 比べるための形"] = {
        "AddressKey": Object.fromEntries([
            "東京都 千代田区　丸の内１－９－１", "面影一丁目二番三号", "龍ヶ崎市", "自由が丘", "三の宮", "髙島屋", "1ー2ー3", "一番町", "二十三番地", "十日町", "百五号",
        ].map(s => [s, AddressKey(s)])),
        "KanjiToNumber": Object.fromEntries(["一", "十", "二十三", "百五", "千二百", "二〇", "三十一", "abc"].map(s => [s, KanjiToNumber(s)])),
    }

    // ---- 2. Scenarios ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true } : { ok: false, issues: r.issues.map(i => ({ path: i.path, reason: i.reason ?? i.code })) }
    }
    const abrPlan = (id: string, prefectures = ["31"], table?: string, cities: string[] = []) => {
        const scenario = ScenarioOf(id)!
        const scopes = { ...(prefectures.length ? { pref: prefectures } : {}), ...(cities.length ? { city: cities } : {}) }
        return BuildScenarioPlan(scenario, { source: { type: "scenario", scopes }, schema: "golden_g", table: table ?? scenario.plan.defaultTable, replace: false })
    }
    const parcelPlan = (cities: string[]) => abrPlan("jp.abr.parcel", [], undefined, cities)
    result["02 シナリオ"] = {
        "町字の Plan": abrPlan("jp.abr.town"),
        "町字の Plan の検証": validate(abrPlan("jp.abr.town")),
        "取得する URL（町字・鳥取県）": ScenarioDownloads(ScenarioOf("jp.abr.town")!, { pref: ["31"] }),
        "取得する URL の数（町字・全国）": ScenarioDownloads(ScenarioOf("jp.abr.town")!, {}).length,
        "取得する URL（住居・鳥取県）": ScenarioDownloads(ScenarioOf("jp.abr.residence")!, { pref: ["31"] }),
        "許可するホスト": IsAllowedScenarioUrl(`${ABR}/mt_town/mt_town_all.csv.zip`),
        "地番：取得する URL（米子市）": ScenarioDownloads(ScenarioOf("jp.abr.parcel")!, { city: ["312029"] }),
        "地番：Plan の検証（市区町村あり）": validate(parcelPlan(["312029"])),
        "地番：市区町村を選んでいない（scope_required）": validate(parcelPlan([])),
        "地番：検査数字が合わない": validate(parcelPlan(["312020"])),
        "町字に市区町村は選べない": validate(abrPlan("jp.abr.town", ["31"], undefined, ["312029"])),
        "ファイルを渡す経路は無い": validate({ ...abrPlan("jp.abr.town"), source: { type: "upload", filename: "mt_town_all.csv.zip" } }),
        "geocode の Plan（既定の列名）": ParseImportPlan({
            version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "a.csv" }, target: { schema: "s", table: "t" },
            geometry: { type: "geocode", sources: ["addr"] },
        }),
        "検証：精度の列がほかの列と重なる": validate({
            version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "a.csv" }, target: { schema: "s", table: "t" },
            columns: [{ source: "addr", name: "geocode_level" }], geometry: { type: "geocode", sources: ["addr"] },
        }),
        "検証：kz_ の列名": validate({
            version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "a.csv" }, target: { schema: "s", table: "t" },
            geometry: { type: "geocode", sources: ["addr"], address_column: "kz_addr" },
        }),
    }

    // ---- 3. No reference data (no import; prefectures and municipalities can be looked up in the master) ----
    const csv = (s: string) => ({ name: "data.csv", content: Buffer.from(s) })
    const geocodePlan = (table: string, extra: Record<string, unknown> = {}) => ({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" }, target: { schema: "golden_g", table },
        columns: [{ source: "name", name: "name", type: "text" }, { source: "pref", name: "pref", type: "text" }, { source: "addr", name: "addr", type: "text" }],
        geometry: { type: "geocode", sources: ["pref", "addr"], ...extra },
    })
    const ADDRESSES = [
        "name,pref,addr",
        "01 号まで（ハイフン・都道府県は別の列）,鳥取県,鳥取市面影1-2-3",
        "02 漢数字・全角,,鳥取県鳥取市面影一丁目２番３号",
        "03 住居の枝番,,鳥取市面影1-2-5-1",
        "04 号が無い（街区まで）,,鳥取市面影1丁目2番99号",
        "05 街区も無い（丁目まで）,,鳥取市面影1-9-9",
        "06 大字だけ（丁目の代表点の重心）,,鳥取市面影",
        "07 住居表示でない地区の番地（地番。町字だけなら大字）,,米子市大字青木123番地",
        "07b 地番の枝番,,米子市青木123-4",
        "07c 地番のその下,,米子市青木123番地4-5",
        "07d 代表点の無い地番（大字に落ちる）,,米子市青木999",
        "07e 無い地番の枝番（番地に落ちる）,,米子市青木123-8",
        "08 小字,,米子市彦名町字中組45",
        "08b 代表点の無い小字（大字の代表点に落ちる）,,米子市彦名町字上組7",
        "09 座標の無い町字（市区町村に落ちる）,,鳥取市東町一丁目220",
        "10 廃止された町字と同じ名前,,鳥取市旧町5",
        "11 異体字,,鳥取市高島3",
        "12 都道府県だけ,鳥取県,",
        "13 市が 2 つ（都道府県なし）,,府中市宮西町",
        "14 都道府県で決まる,,東京都府中市宮西町",
        "15 空,,",
        "16 当たらない,,どこでもない町",
    ].join("\n") + "\n"
    result["03 参照データが無い（市区町村まで）"] = await ingest(WRITER_USER, geocodePlan("no_ref"), csv(ADDRESSES))

    // ---- 4. Importing ABR (join the base and the position reference) ----
    const townImport = await ingest(WRITER_USER, abrPlan("jp.abr.town"))
    result["04 ABR の取り込み"] = {
        "町字": townImport,
        "町字の行": await rows(`SELECT lg_code, machiaza_id, pref, city, oaza_cho, chome, koaza, rsdt_addr_flg, ablt_date::text, ST_AsText(geom) AS geom, ST_SRID(geom) AS srid
            FROM golden_g.jp_abr_towns ORDER BY lg_code, machiaza_id NULLS FIRST`),
        "取りに行った URL": fetched.splice(0),
        "出典": (await rows(`SELECT properties->'source'->>'attribution' AS a FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_g' AND table_name = 'jp_abr_towns'`))[0]?.a,
    }

    // ---- 5. geocode (town/street only) ----
    const geocoded = async (table: string, level = "geocode_level", address = "geocode_address") => rows(`
        SELECT name, ${level} AS level, ${address} AS address, ST_AsText(geom, 6) AS geom
        FROM golden_g.${table} ORDER BY name`)
    result["05 geocode（町字だけ）"] = {
        "取り込み": await ingest(WRITER_USER, geocodePlan("towns_only"), csv(ADDRESSES)),
        "行": await geocoded("towns_only"),
    }

    // Split by world grid square: points are made inside PG, so the mesh code is also assigned inside PG (6th order). Same code as JS WorldMeshCode.
    // An address that does not match gets NULL for both geometry and code; the row count stays as the original (points are not split)
    result["05b geocode・世界メッシュで分ける"] = await (async () => {
        const { WorldMeshCode } = await import("../../../../shared/plugin/global/world_mesh")
        const imported = await ingest(WRITER_USER, geocodePlan("towns_split"), csv(ADDRESSES))
        const splitPlan = { ...geocodePlan("towns_split2"), split: { level: 6 } }
        const r = await ingest(WRITER_USER, splitPlan, csv(ADDRESSES))
        const got = await rows(`SELECT name, world_mesh, src_no, ST_X(geom) AS x, ST_Y(geom) AS y, ST_SRID(geom) AS srid FROM golden_g.towns_split2 ORDER BY src_no`)
        return {
            "取り込み": { status: r.status, row_count: r.row_count, columns: r.summary?.columns, geometry: r.summary?.geometry, null_geometry_rows: r.summary?.null_geometry_rows },
            "分けない取り込みと行の数が同じ": r.row_count === imported.row_count,
            "コードは JS と同じ": got.every((g: any) => g.x === null ? g.world_mesh === null : g.world_mesh === WorldMeshCode(Number(g.x), Number(g.y), 6)),
            "行": got.map((g: any) => ({ name: g.name, world_mesh: g.world_mesh, src_no: g.src_no, srid: g.srid })),
        }
    })()

    // ---- 6. Adding blocks and residences ----
    result["06 街区・住居の取り込み"] = {
        "街区": await ingest(WRITER_USER, abrPlan("jp.abr.block")),
        "住居": await ingest(WRITER_USER, abrPlan("jp.abr.residence")),
        // Candidates come from the region master (jp.area). About 1,900 nationwide, so only the count and a sample
        "GET /scenarios/jp.abr.parcel/scopes/city（地域のマスターから）": await call("scenarios", "get_index", WRITER_USER, ["jp.abr.parcel", "scopes", "city"])
            .then(r => r.status === 200 ? { count: r.body.rows.length, "米子市": r.body.rows.find((c: { value: string }) => c.value === "312029") ?? null } : r.status),
        "地番（米子市）": await ingest(WRITER_USER, parcelPlan(["312029"])),
        "ABR のテーブルの索引（キー）": (await rows(`SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = 'golden_g' AND tablename LIKE 'jp_abr_%' AND indexdef NOT LIKE '%gist%' AND indexdef NOT LIKE '%UNIQUE%' ORDER BY 1`))
            .map(r => `${r.tablename}: ${r.indexdef.replace(/^.* USING /, "")}`),
        "地番の行": await rows(`SELECT prc_num1, prc_num2, prc_num3, ST_AsText(geom) AS geom FROM golden_g.jp_abr_parcels ORDER BY prc_id`),
        "住居の行": await rows(`SELECT lg_code, machiaza_id, blk_num, rsdt_num, rsdt_num2, ST_AsText(geom) AS geom FROM golden_g.jp_abr_residences ORDER BY rsdt_num`),
        "取りに行った URL": fetched.splice(0),
        "targets の参照データ": Object.fromEntries(Object.entries((await call("imports", "get_targets", WRITER_USER)).body.rows[0].references as Record<string, any>)
            .map(([k, v]) => [k, { table: `${v.schema}.${v.table}`, exists: v.exists, readable: v.readable, version: v.version }])),
    }
    const fullImport = await ingest(WRITER_USER, geocodePlan("full"), csv(ADDRESSES))
    result["07 geocode（街区・住居・地番まで）"] = {
        "取り込み": { ...fullImport, import_id: undefined },
        "行": await geocoded("full"),
        "列": await rows(`SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = 'golden_g.full'::regclass AND a.attnum > 0 ORDER BY a.attnum`),
        "一時テーブルを残さない": (await rows(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_g' AND relname LIKE 'kz%'`)).length,
        "4326 に変換・列の名前を変える・住所の列を足さない": await ingest(WRITER_USER, geocodePlan("renamed", { column: "pt", level_column: "precision", address_column: null, transform_srid: 4326 }), csv(ADDRESSES))
            .then(async r => ({ summary: r.summary, rows: (await rows(`SELECT name, precision, ST_SRID(pt) AS srid, ST_AsText(pt, 6) AS pt FROM golden_g.renamed WHERE name < '03' ORDER BY name`)) })),
    }

    // ---- 7c. Adding the same CSV: into a table made by geocode. The precision and address columns are filled by the geocode append, and are empty for an append without position.
    //      Adding by geocode to a table without the precision column fails (the web UI's ExistingColumnsDiff counts the columns the import side owns = GeocodeResultColumns)
    const { GeocodeResultColumns } = await import("../../../../shared/ingest/geocode")
    const appendPlan = (table: string, geometry: Record<string, unknown>) => ({ ...geocodePlan(table), target: { schema: "golden_g", table, if_exists: "append" }, geometry })
    await ingest(WRITER_USER, geocodePlan("again"), csv(ADDRESSES))
    await ingest(WRITER_USER, { ...geocodePlan("plain"), geometry: { type: "none" } }, csv(ADDRESSES))
    const levels = async (table: string) => rows(`SELECT count(*)::int AS n, count(geocode_level)::int AS level, count(geocode_address)::int AS address FROM golden_g.${table}`)
    result["07c 同じ CSV を足す"] = {
        "GeocodeResultColumns": {
            "既定": GeocodeResultColumns({}),
            "名前を変える・住所の列を足さない": GeocodeResultColumns({ level_column: "precision", address_column: null }),
        },
        "geocode で足す": await ingest(WRITER_USER, appendPlan("again", { type: "geocode", sources: ["pref", "addr"] }), csv(ADDRESSES))
            .then(async r => ({ status: r.status, row_count: r.row_count, error: r.error, rows: await levels("again") })),
        "位置なしで足す": await ingest(WRITER_USER, appendPlan("again", { type: "none" }), csv(ADDRESSES))
            .then(async r => ({ status: r.status, row_count: r.row_count, error: r.error, rows: await levels("again") })),
        "精度の列の無いテーブルへ geocode で足す": await ingest(WRITER_USER, appendPlan("plain", { type: "geocode", sources: ["pref", "addr"] }), csv(ADDRESSES))
            .then(r => ({ status: r.status, error: r.error })),
    }

    // ---- 7b. List of unmatched addresses (not stored in the DB; in the report store) ----
    const unmatched = (user: User, id: string) => call("imports", "get_unmatched", user, [id])
    const report = await unmatched(WRITER_USER, fullImport.import_id)
    result["07b 照会できなかった住所の一覧"] = {
        "応答": report.status,
        "CSV": report.status === 200 ? Buffer.from(report.body).toString("utf-8").split("\r\n") : null,
        "kazamap_meta に住所を置かない（imports の summary に住所が無い）": !JSON.stringify((await rows(`SELECT properties FROM ${SYSTEM_SCHEMA}.imports_live WHERE uid = $1`, [fullImport.import_id]))[0]?.properties ?? {}).includes("どこでもない"),
        "ほかの利用者には見えない": (await unmatched(OTHER_USER, fullImport.import_id)).status,
        "形が違う id": (await unmatched(WRITER_USER, "../../etc/passwd")).status,
    }

    // ---- 8. Sample (POST /imports/geocode) ----
    const samples = (values: unknown) => call("imports", "post_geocode", WRITER_USER, [], {}, { values }).then(r => r.status === 200 ? r.body.rows : { status: r.status, reason: r.body?.reason })
    result["08 見本"] = {
        "値の順に": await samples(["鳥取県鳥取市面影1-2-3", "", "鳥取市面影", "府中市", "鳥取県鳥取市面影1-2-3", "どこでもない"]),
        "形が違う": await samples("abc"),
        "読めないロール（市区町村まで引ける）": await call("imports", "post_geocode", NOSEL_USER, [], {}, { values: ["鳥取市面影"] }).then(r => ({ status: r.status, reason: r.body?.reason })),
    }

    // ---- 8b. Search box (GET /geocode/search): does not use reference data the user imported; looks up by the master's names only
    const search = (user: User, qs: Record<string, string>) => call("geocode", "get_search", user, [], {}, {}, qs)
        .then(r => r.status === 200 ? r.body.rows.map((x: any) => ({ kind: x.kind, level: x.level, label: x.label, lng: x.lng, lat: x.lat })) : { status: r.status, reason: r.body?.reason })
    result["08b 検索ボックス"] = {
        "番地は引かない（取り込んだ ABR の住所は使わない）": await search(WRITER_USER, { q: "鳥取県鳥取市面影1-2-3" }),
        "市区町村（マスターの名前）": await search(WRITER_USER, { q: "鳥取市" }),
        "同名の市（マスターの名前）": await search(WRITER_USER, { q: "府中市" }),
        "緯度経度は先に読む": await search(WRITER_USER, { q: "35.5, 134.2" }),
        "参照データを読めないロールでも同じ": await search(NOSEL_USER, { q: "鳥取市" }),
    }

    // ---- 9. Adding geometry later (geocode) ----
    await ingest(WRITER_USER, { ...geocodePlan("later"), geometry: { type: "none" } }, csv(ADDRESSES))
    const laterUid = (await rows(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_g' AND table_name = 'later'`))[0].uid
    const added = await call("tables", "post_index", WRITER_USER, [laterUid, "geometry"], {}, { geometry: { type: "geocode", sources: ["pref", "addr"], column: "geom" } })
    result["09 後からジオメトリを追加"] = {
        "応答": { status: added.status, ...(added.status === 200 ? { ...added.body.rows[0], table_uid: "<table>" } : { reason: added.body?.reason }) },
        "行（取り込みと同じ）": JSON.stringify(await geocoded("later")) === JSON.stringify(await geocoded("full")),
        "もう一度（精度の列が既にある → column_exists）": await call("tables", "post_index", WRITER_USER, [laterUid, "geometry"], {}, { geometry: { type: "geocode", sources: ["addr"], column: "geom2" } })
            .then(r => ({ status: r.status, reason: r.body?.reason })),
    }

    // ---- 10. A role that cannot read the reference data (town/street cannot be looked up, only down to the municipality) ----
    result["10 参照データを読めないロール（市区町村まで）"] = {
        "取り込み": await ingest(NOSEL_USER, geocodePlan("nosel"), csv(ADDRESSES)).then(r => ({ ...r, import_id: undefined })),
        "テーブルを残さない": (await rows(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_g' AND relname = 'nosel'`)).length,
    }
} finally {
    await CloseIngestQueue().catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
}

// import_id changes on every run, so drop it
compareGolden(GOLDEN_PATH, JSON.parse(JSON.stringify(result, (k, v) => k === "import_id" ? undefined : v)))
process.exit(0)
