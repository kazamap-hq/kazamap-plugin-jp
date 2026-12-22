// Golden test for data export cases that use the Japan pack's region master jp.area.
// Split out of the core data_export.ts (which runs without a pack). Setup and helpers are in the core api/test/golden/data_export_setup.ts.
//
// - Area: region (boundaries of the reference data jp.municipality; regions missing from the reference data are filled with master shapes; a role that cannot read the reference data; an unknown region)
// - List of regions in an area (GET /exports/regions/jp.area/...), regions with data and their counts (POST /exports/regions/jp.area/...), and canceled when stopped
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/data_export_regions.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { TEST_USER_UID, compareGolden, RunService } from "../../../../api/test/golden/common"
import {
    USER, Services, CountExportRegions, RewriteXlsxStylesXml, addLayer, appConfig, event, failure, logCount, p3, post, run, sql, table, WithDataExport, type Actor,
} from "../../../../api/test/golden/data_export_setup"
import { NameTextsFor } from "../../../../api/src/manager/mail_texts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "data_export_regions.golden.json")
const result: Record<string, unknown> = {}

await WithDataExport(async ({ audits }) => {
    await addLayer("GOLD-XLYR-0000-0004", TEST_USER_UID, "場所", "query", { query: "SELECT id, name, geom FROM places", search_path: ["golden_x"] })

    // ---- 1. Area: region (from section 15 of the core data_export.ts) ----
    const p1: Record<string, unknown> = {}
    const region = (...regions: [string, string][]) => ({ kind: "region", master: "jp.area", regions: regions.map(([level, code]) => ({ level, code })) })
    p1["範囲：地域（参照データの境界。千代田区の形に新宿区の点が入る）"] = await p3(USER, { source: table("places", { columns: ["id", "name"] }), area: region(["municipality", "13101"]), format: "csv" })
    p1["範囲：地域（参照データに無い大阪府はマスターの形で補う）"] = await p3(USER, {
        source: table("places", { columns: ["id", "name"] }), area: region(["municipality", "13101"], ["pref", "27"]), format: "csv",
    })
    p1["範囲：地域（参照データを読めないロールはマスターの形）"] = await (async () => {
        await sql("REVOKE SELECT ON golden_x.n03 FROM golden_x_user")
        const r = await p3(USER, { source: table("places", { columns: ["id", "name"] }), area: region(["municipality", "13101"]), format: "csv" })
        await sql("GRANT SELECT ON golden_x.n03 TO golden_x_user")
        return r
    })()
    p1["範囲：地域（都道府県・マスターの形）"] = await p3(USER, { source: table("places", { columns: ["id", "name"] }), area: region(["pref", "27"]), format: "csv" })
    p1["範囲：無い地域 → 400 invalid_area"] = await post(USER, { source: table("places"), area: region(["municipality", "99999"]), format: "csv" })
    // The four exports whose area is a region are above (wait for the audit log, which arrives after the record is finished)
    await audits.waitFor(4, l => !!l.area)
    p1["監査ログ（地域は出さない）"] = audits.take().filter(l => l.area).map(l => ({ ...l, file_size: typeof l.file_size === "number" ? "<number>" : l.file_size }))
    result["1 範囲：地域"] = p1

    // ---- 2. List of regions in an area (from section 16 of the core data_export.ts) ----
    const canDataExportOf = async (actor: Actor) =>
        ((await RunService(Services.auth.get_me, { path: [], queryString: {} }, event(actor))) as any).body?.rows?.[0]?.canDataExport ?? null
    const regionsOf = async (actor: Actor, routePath: string[]) => {
        const r = await run("get_index", actor, ["regions", ...routePath])
        return r.status === 200 ? r.body.rows as any[] : failure(r)
    }
    const p4r: Record<string, unknown> = {}
    p4r["マスターの一覧（id と段）"] = ((await regionsOf(USER, [])) as any[]).map(m => `${m.id}: ${m.levels.map((l: any) => l.id).join(", ")}`)
    p4r["jp.area の都道府県（数と先頭）"] = (rows => Array.isArray(rows) ? { count: rows.length, first: rows[0] } : rows)(await regionsOf(USER, ["jp.area", "pref"]))
    p4r["jp.area の市区町村（祖先をつないだ名前・祖先の code）"] = (rows => Array.isArray(rows) ? rows.find(r => r.code === "13101") ?? null : rows)(await regionsOf(USER, ["jp.area", "municipality"]))
    p4r["jp.area の区（先頭）"] = (rows => Array.isArray(rows) ? rows[0] ?? null : rows)(await regionsOf(USER, ["jp.area", "ward"]))
    p4r["無い段 → 404"] = { level: await regionsOf(USER, ["jp.area", "none"]), extra: await regionsOf(USER, ["jp.area", "pref", "x"]) }
    appConfig.data_export = { access: "none" }
    p4r["access: none → 403"] = { me: await canDataExportOf(USER), values: await regionsOf(USER, ["jp.area", "pref"]) }
    delete appConfig.data_export
    result["2 範囲の地域の一覧"] = p4r

    // ---- 3. Regions with data and their counts (from section 17 of the core data_export.ts) ----
    const countOf = async (actor: Actor, routePath: string[], data: unknown) => {
        const r = await run("post_index", actor, ["regions", ...routePath], data)
        if (r.status !== 200) { return failure(r) }
        const lines = String(r.text ?? "").split("\n").filter(l => l.trim())
        return { contentType: r.headers?.["content-type"], last: lines.length ? JSON.parse(lines[lines.length - 1]) : null }
    }
    const p5: Record<string, unknown> = {}
    p5["テーブル：都道府県ごとの件数"] = await countOf(USER, ["jp.area", "pref"], { source: table("places"), phase: "count" })
    p5["テーブル：都道府県ごとの有無"] = await countOf(USER, ["jp.area", "pref"], { source: table("places"), phase: "exists" })
    p5["テーブル：市区町村（6677 の列を選ぶ。千代田区と新宿区だけ形がある）"] = await countOf(USER, ["jp.area", "municipality"], {
        source: table("places"), geometry_column: "geom6677", phase: "count",
    })
    p5["テーブル：表の絞り込みも同じ"] = await countOf(USER, ["jp.area", "pref"], {
        source: table("places", { filter: [{ column: "name", op: "eq", value: "大阪市" }] }), phase: "count",
    })
    p5["クエリ：行ごとの SRID"] = await countOf(USER, ["jp.area", "pref"], {
        source: { kind: "query", sql: "SELECT id, ST_Transform(geom, 3857) AS g FROM golden_x.places" }, phase: "count",
    })
    p5["クエリ：包んだ後に複数文になる SQL → 400 query_failed（42601）"] = await countOf(USER, ["jp.area", "pref"], {
        source: { kind: "query", sql: "SELECT geom FROM golden_x.places) AS x; INSERT INTO golden_x.log VALUES (9); SELECT * FROM (SELECT 1" }, phase: "count",
    }).then(async r => ({ ...r as object, log: await logCount() }))
    p5["レイヤ"] = await countOf(USER, ["jp.area", "pref"], { source: { kind: "layer", layer_uid: "GOLD-XLYR-0000-0004" }, phase: "count" })
    p5["ジオメトリの列の無いテーブル → no_geometry"] = await countOf(USER, ["jp.area", "pref"], { source: table("odd"), phase: "count" })
    p5["無い列 → invalid_column"] = await countOf(USER, ["jp.area", "pref"], { source: table("places"), geometry_column: "name", phase: "count" })
    p5["無いマスター・段 → 404"] = {
        master: await countOf(USER, ["xx.none", "pref"], { source: table("places"), phase: "count" }),
        level: await countOf(USER, ["jp.area", "none"], { source: table("places"), phase: "count" }),
    }
    p5["本文の形が違う → 400"] = await countOf(USER, ["jp.area", "pref"], { source: table("places"), phase: "sum" })
    p5["sql_access が none ならクエリは 403"] = await (async () => {
        appConfig.sql_access = "none"
        const r = await countOf(USER, ["jp.area", "pref"], { source: { kind: "query", sql: "SELECT geom FROM golden_x.places" }, phase: "count" })
        delete appConfig.sql_access
        return r
    })()
    appConfig.data_export = { access: "none" }
    p5["access: none → 403"] = await countOf(USER, ["jp.area", "pref"], { source: table("places"), phase: "count" })
    delete appConfig.data_export
    // Stop: cancel the running statement with pg_cancel_backend from a connection of the same role, giving canceled
    p5["止めると canceled"] = await (async () => {
        const abort = new AbortController()
        setTimeout(() => abort.abort(), 500)
        const started = Date.now()
        const r = await CountExportRegions(
            { kind: "query", sql: "SELECT geom FROM golden_x.places, pg_catalog.pg_sleep(10) AS s", searchPath: null, geometryColumn: null, pgRole: "golden_x_user", layerName: null, layerUid: null },
            { master: "jp.area", level: "pref", phase: "count", userUid: TEST_USER_UID, signal: abort.signal },
        ).then(() => null, (e: any) => e.reason)
        return { reason: r, stoppedSoon: Date.now() - started < 5000 }
    })()
    result["3 データのある地域と件数"] = p5
})

// ---- 4. Japanese translations (texts of ja_jp; the core runs without a pack and sees only English, so that the translations actually appear is checked here) ----
const XLSX_STYLES = '<numFmt formatCode="dd/mm/yy" numFmtId="165"/><numFmt formatCode="dd/mm/yyyy\\ hh:mm:ss" numFmtId="166"/><numFmt formatCode="dd/mm/yyyy\\ hh:mm:ss.000" numFmtId="167"/>'
result["4 日本語の訳"] = {
    "xlsx の日付の書式（ja_JP・言語だけの ja・英語）": { ja_JP: RewriteXlsxStylesXml(XLSX_STYLES, "ja_JP"), ja: RewriteXlsxStylesXml(XLSX_STYLES, "ja" as never), en_US: RewriteXlsxStylesXml(XLSX_STYLES, "en_US") },
    "書き出しの緯度経度の列名（ja_JP・英語）": { ja_JP: NameTextsFor("ja_JP"), en_US: NameTextsFor("en_US") },
}

compareGolden(GOLDEN_PATH, result)
