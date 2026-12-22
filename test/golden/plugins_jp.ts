// Golden test of the pack interface in a build with the Japan pack (all_jp: jp, ja_jp, jp_crs). No DB.
// Split out of the core plugins.ts (gen.mjs and LoadPacks checks; runs without a pack): the parts that assume jp in this build.
// - Aliases (pre-pack id -> current id)
// - Format aliases (fgd -> jp.fgd), range checks, hosts to fetch from, and file detection (detect in the manifest)
// - The list and Plan generation APIs (GET /scenarios, POST /scenarios/:id/plan) and Plan validation (old scenario ids, geocoder default)
// - Built-in basemaps and fonts narrowed by region, narrowing in GET /system/map and the initial view
// - Disabling active regions (UseActiveRegions, UseAppRegions), the JSON Schema enum, and regions in setup
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/plugins_jp.ts

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const { BuiltinBasemaps, BuiltinFonts, ResolveRegions, Packs } = await import("../../../../shared/plugin/registry")
const { ResolveMapSettings } = await import("@src/service/system")
const warn = console.warn
const warnings: string[] = []

// ---- Aliases (pre-pack id -> current id). The jp pack of this build
const { CanonicalId } = await import("../../../../shared/plugin/registry")
result["aliases"] = {
    normalizer: [CanonicalId("normalizer", "date_ja"), CanonicalId("normalizer", "jp.date_ja"), CanonicalId("normalizer", "half_width")],
    code: [CanonicalId("code", "municipality"), CanonicalId("code", "postal"), CanonicalId("code", "zz.unknown")],
    grid: [CanonicalId("grid", "mesh")],
}

// ---- Format aliases (fgd -> jp.fgd) and range checks (the jp pack of this build)
const { CanonicalFormat, ScenarioOf } = await import("../../../../shared/plugin/registry")
const { ScenarioScopeIssues, ScenarioFetchHosts, IsAllowedScenarioUrl, DetectScenarioFile } = await import("../../../../shared/ingest/scenarios")
const parcel = ScenarioOf("jp.abr.parcel")!
const n03 = ScenarioOf("jp.ksj.n03")!
result["readers_scenarios"] = {
    formats: [CanonicalFormat("fgd"), CanonicalFormat("fgd_dem"), CanonicalFormat("jp.fgd"), CanonicalFormat("csv")],
    hosts: ScenarioFetchHosts(),
    // Hosts are per scenario (an ABR URL cannot be fetched from the N03 host)
    host_per_scenario: [IsAllowedScenarioUrl("https://nlftp.mlit.go.jp/x.zip", n03.acquire!.hosts), IsAllowedScenarioUrl("https://data.address-br.digital.go.jp/x.zip", n03.acquire!.hosts)],
    scopes: {
        ok: ScenarioScopeIssues(n03, { pref: ["13", "01"] }),
        unknown_value: ScenarioScopeIssues(n03, { pref: ["48"] }),
        url_like_value: ScenarioScopeIssues(n03, { pref: ["../x"] }),
        unknown_scope: ScenarioScopeIssues(n03, { city: ["312029"] }),
        duplicate: ScenarioScopeIssues(n03, { pref: ["13", "13"] }),
        required: ScenarioScopeIssues(parcel, {}),
        check_digit: ScenarioScopeIssues(parcel, { city: ["312020"] }),
        too_many: ScenarioScopeIssues(parcel, { city: Array.from({ length: 51 }, () => "312029") }).map(i => i.reason),
    },
}

// ---- File detection (detect in the manifest; declared instead of a function)
{
    const kenColumns = Array.from({ length: 15 }, (_v, i) => ({ name: `column${String(i).padStart(2, "0")}`, geometry: false }))
    const detect = (format: string, columns: { name: string, geometry: boolean }[], values: Record<string, unknown> = {}) =>
        DetectScenarioFile({ format, columns, values: new Map(Object.entries(values)) })?.id ?? null
    result["scenario_detect"] = {
        n03: detect("shapefile", [{ name: "n03_001", geometry: false }, { name: "N03_004", geometry: false }, { name: "N03_007", geometry: false }, { name: "geom", geometry: true }]),
        n03_no_geometry: detect("csv", [{ name: "N03_001", geometry: false }, { name: "N03_004", geometry: false }, { name: "N03_007", geometry: false }]),
        ken_all: detect("csv", kenColumns, { column02: " 1000001 " }),
        ken_all_bad_value: detect("csv", kenColumns, { column02: "100-0001" }),
        ken_all_xlsx: detect("xlsx", kenColumns, { column02: "1000001" }),
        ken_all_16_columns: detect("csv", [...kenColumns, { name: "column15", geometry: false }], { column02: "1000001" }),
    }
}

// ---- The list and Plan generation APIs (GET /scenarios, POST /scenarios/:id/plan)
{
    // Settings absent from app.yaml (import.reference and default_schema use defaults)
    process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-plugins-config-"))
    const { default: ScenariosService } = await import("@src/service/scenarios")
    const service = ScenariosService()
    type Fn = (params: Record<string, unknown>, event: Record<string, unknown>) => Promise<{ statusCode?: number, body?: unknown }>
    const call = async (def: unknown, params: Record<string, unknown>) => {
        const r = await (def as [Fn])[0](params, {})
        // Success is { result, rows: [body] }; failure is { result: false, reason, ... }
        const body = r.body as { rows?: unknown[] } | undefined
        return { status: r.statusCode ?? 200, body: (r.statusCode ?? 200) === 200 ? body?.rows?.[0] : body }
    }
    const list = async (queryString: Record<string, unknown>) => {
        const r = await call(service.get_index, { queryString })
        const body = r.body as { groups?: { id: string }[], scenarios?: { id: string, region: string }[], reason?: string }
        return r.status === 200 ? { groups: body.groups!.map(g => g.id), scenarios: body.scenarios!.map(p => `${p.region}:${p.id}`) } : { status: r.status, reason: body.reason }
    }
    const plan = async (id: string, data: unknown, rest = ["plan"]) => {
        const r = await call(service.post_index, { path: [id, ...rest], data })
        const body = r.body as { reason?: string, detail?: { path: unknown[], reason?: string }[] } | undefined
        return r.status === 200 ? body : { status: r.status, reason: body?.reason, issues: body?.detail?.map(i => `${i.path.join(".")}:${i.reason}`) }
    }
    result["scenarios_api"] = {
        list_all: await list({}),
        list_jp_municipality: await list({ region: "jp", provides: "municipality" }),
        list_other_region: await list({ region: "zz" }),
        // The kinds of reference data come from registration. An unknown kind is empty; a wrong shape is 400
        list_unknown_provides: await list({ provides: "x" }),
        list_bad_provides: await list({ provides: "x".repeat(65) }),
        plan_n03_tokyo: await plan("jp.ksj.n03", { source: { type: "scenario", scopes: { pref: ["13"] } }, schema: "s" }),
        plan_n03_upload_default_table: await plan("jp.ksj.n03", { source: { type: "upload", filename: "N03-20260101_GML.zip", entry: "N03-20260101.shp" }, schema: "s" }),
        plan_bad_scope: await plan("jp.ksj.n03", { source: { type: "scenario", scopes: { pref: ["48"] } }, schema: "s" }),
        plan_parcel_without_city: await plan("jp.abr.parcel", { schema: "s" }),
        plan_abr_upload: await plan("jp.abr.town", { source: { type: "upload", filename: "a.zip" }, schema: "s" }),
        plan_unknown_field: await plan("jp.ksj.n03", { schema: "s", url: "https://evil.example/" }),
        // Scenarios with only column presets (no Plan) no longer exist in jp (P11 also became auto fetch). ScenarioOf returns only those with a Plan, which is
        // the same path as an unknown id (404 plan_unknown)
        plan_unknown: await plan("jp.zz", { schema: "s" }),
        plan_no_suffix: await plan("jp.ksj.n03", { schema: "s" }, []),
    }
    const api = result.scenarios_api as Record<string, { status?: number }>
    check("POST /scenarios/:id/plan：範囲の値が一覧に無ければ 400", api.plan_bad_scope.status === 400)
}

// ---- Plan validation: old scenario ids have no alias (plugin_required); the old format fgd is also read as an alias in the server preview
const { ParseImportPlan, ParseServerPreviewRequest } = await import("../../../../shared/types/import")
const reasonsOf = (p: unknown) => { const r = ParseImportPlan(p); return r.ok ? "ok" : r.issues.map(i => `${i.path.join(".")}:${i.reason ?? i.code}`) }
const scenarioPlan = (id: string) => ({
    version: 1, kind: "table", format: "shapefile", source: { type: "scenario", scopes: {} }, scenario: { id, version: "2026-01-01" },
    target: { schema: "s", table: "t" }, geometry: { type: "native", column: "geom", srid: 6668 },
})
const geocodePlan = (geocoder: string | undefined) => ({
    version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "a.csv" }, target: { schema: "s", table: "t" },
    geometry: { type: "geocode", sources: ["addr"], ...(geocoder ? { geocoder } : {}) },
})
result["plan_ids"] = {
    scenario_new: reasonsOf(scenarioPlan("jp.ksj.n03")),
    scenario_old: reasonsOf(scenarioPlan("ksj_n03")),
    server_preview_old_format: (r => r.ok ? r.request.format : r.issues)(ParseServerPreviewRequest({ format: "fgd" })),
    server_preview_core_format: (r => r.ok ? r.request.format : r.issues.map(i => i.reason))(ParseServerPreviewRequest({ format: "csv" })),
    // Geocoder: omitted means the default (jp.abr); an unknown one is plugin_required
    geocoder_default: (r => r.ok && r.plan.geometry.type === "geocode" ? r.plan.geometry.geocoder : r)(ParseImportPlan(geocodePlan(undefined))),
    geocoder_unknown: reasonsOf(geocodePlan("zz.geo")),
}
{
    // Aliases of precision values (pref etc. of imports.summary before the pack) and display order
    const { CanonicalGeocodeLevel, OrderedGeocodeLevels, GeocodeReportLevels, DefaultGeocoder } = await import("../../../../shared/ingest/geocode")
    const { ReferenceOf } = await import("../../../../shared/plugin/registry")
    result["geocode_levels"] = {
        canonical: ["pref", "jp.pref", "parcel", "unknown", "zz"].map(CanonicalGeocodeLevel),
        ordered_old_summary: OrderedGeocodeLevels({ unknown: 1, city: 2, rsdtdsp_rsdt: 3, pref: 4, "jp.pref": 5 }),
        report_levels: GeocodeReportLevels(DefaultGeocoder()!),
        reference_aliases: ["municipality", "postal", "abr_town", "jp.abr_parcel", "nothing"].map(k => ReferenceOf(k)?.id ?? null),
    }
}
check("Plan：旧シナリオ ID は plugin_required", JSON.stringify((result.plan_ids as { scenario_old: unknown }).scenario_old).includes("plugin_required"))

// ---- Narrowing by region (those in this build's plugins/; jp is included)
const ids = (xs: { id: string }[]) => xs.map(x => x.id)
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
result["regions"] = {
    packs: Packs().map(p => p.manifest.id),
    resolved: { configured: ResolveRegions(["jp", "zz"], ["jp"]), default: ResolveRegions(undefined, ["jp"]), empty: ResolveRegions([], ["jp"]), no_default: ResolveRegions(undefined, []) },
    basemaps: { all: ids(BuiltinBasemaps()), none: ids(BuiltinBasemaps([])), jp: ids(BuiltinBasemaps(["jp"])) },
    fonts: { all: ids(BuiltinFonts()), none: ids(BuiltinFonts([])), jp: ids(BuiltinFonts(["jp"])) },
}
const saved = process.env.KAZAMAP_DEFAULT_REGIONS
const settingsIds = (config: Parameters<typeof ResolveMapSettings>[0], env: string | undefined) => {
    if (env === undefined) { delete process.env.KAZAMAP_DEFAULT_REGIONS } else { process.env.KAZAMAP_DEFAULT_REGIONS = env }
    const s = ResolveMapSettings(config)
    return { basemaps: ids(s.basemaps), fonts: ids(s.fonts), default_basemap: s.default_basemap, default_font: s.default_font, default_view: s.default_view }
}
result["system_map"] = {
    env_unset: settingsIds({}, undefined),
    env_jp: settingsIds({}, "jp"),
    env_jp_but_regions_empty: settingsIds({ regions: [] }, "jp"),
    regions_jp_env_unset: settingsIds({ regions: ["jp"] }, undefined),
    jp_basemap_named_but_region_off: settingsIds({ regions: [], map: { basemaps: ["osm", "gsi_pale"] } }, "jp"),
    region_not_in_build: settingsIds({ regions: ["zz"] }, undefined),
    // Initial map view: default_view in app.yaml -> if exactly one region, its extent -> null (whole world). A wrong shape is ignored
    view_center: settingsIds({ regions: ["jp"], map: { default_view: { center: [133.2, 35.4], zoom: 11, extra: 1 } as never } }, undefined),
    view_bbox: settingsIds({ regions: [], map: { default_view: { bbox: [133, 35, 134, 36] } } }, undefined),
    view_invalid: settingsIds({ regions: ["jp"], map: { default_view: { center: [200, 35], zoom: 11 } } }, undefined),
    // A north-south reversed extent is ignored as a wrong shape (west > east is valid: it crosses the antimeridian)
    view_inverted_bbox: settingsIds({ regions: [], map: { default_view: { bbox: [133, 36, 134, 35] } } }, undefined),
    view_antimeridian_bbox: settingsIds({ regions: [], map: { default_view: { bbox: [134, 35, 133, 36] } } }, undefined),
}
if (saved === undefined) { delete process.env.KAZAMAP_DEFAULT_REGIONS } else { process.env.KAZAMAP_DEFAULT_REGIONS = saved }
console.warn = warn
const sm = result.system_map as Record<string, { basemaps: string[], fonts: string[] }>
check("GET /system/map：既定の地域が無ければコアだけ", sm.env_unset.basemaps.join() === "openfreemap_positron,openfreemap_liberty,openfreemap_bright,openfreemap_dark,openfreemap_fiord,osm,osm_dark,s2cloudless_2016" && sm.env_unset.fonts.join() === "noto_sans")
check("GET /system/map：環境変数の既定の地域が使われる", sm.env_jp.basemaps.includes("gsi_pale") && sm.env_jp.fonts.includes("noto_sans_cjk_jp"))
check("GET /system/map：app.yaml の regions が環境変数に勝つ", !sm.env_jp_but_regions_empty.basemaps.includes("gsi_pale") && sm.regions_jp_env_unset.basemaps.includes("gsi_pale"))
check("GET /system/map：止めた地域の id を書いても出ない", !sm.jp_basemap_named_but_region_off.basemaps.includes("gsi_pale"))
{
    const views = result.system_map as Record<string, { default_view: unknown }>
    const view = (k: string) => JSON.stringify(views[k].default_view)
    check("GET /system/map：初めの表示は先頭の地域の範囲・無ければ全世界（null）", view("env_jp") === "{\"bbox\":[122,20,154,46]}" && view("env_unset") === "null")
    check("GET /system/map：default_view が地域の範囲に勝つ・知らないキーは落とす", view("view_center") === "{\"center\":[133.2,35.4],\"zoom\":11}" && view("view_bbox") === "{\"bbox\":[133,35,134,36]}")
    check("GET /system/map：形の違う default_view は無視して地域の範囲", view("view_invalid") === "{\"bbox\":[122,20,154,46]}" && view("view_inverted_bbox") === "null")
    check("GET /system/map：default_view の bbox は西が東より大きければ日付変更線をまたぐ範囲（東を +360）", view("view_antimeridian_bbox") === "{\"bbox\":[134,35,493,36]}")
}

// ---- Disabling active regions. Things of a disabled region appear nowhere (import entry, public data, guessing, JSON Schema)
{
    const registry = await import("../../../../shared/plugin/registry")
    const { UseActiveRegions, CurrentRegions, ActivePacks, Normalizers, CodeKeys, Grids, SridProviders, Readers, Scenarios, ScenarioEntries, ColumnPresets, References, Geocoders, RegionBBoxes, RegionEncodings } = registry
    const { ImportPlanJsonSchema } = await import("../../../../shared/types/import")
    const { FallbackEncoding } = await import("../../../../shared/ingest/encoding")
    const { SridOptions } = await import("../../../../shared/ingest/srid")
    const { default: ScenariosService } = await import("@src/service/scenarios")
    const { default: SystemService } = await import("@src/service/system")
    const { UseAppRegions, WithRegions } = await import("@src/manager/regions")
    const { CheckAppConfig } = await import("@src/manager/setup/app")
    const { Put: PutConfig, Delete: DeleteConfig } = await import("../../../../shared/helpers/config")
    type Fn = (params: Record<string, unknown>, event: Record<string, unknown>) => Promise<{ statusCode?: number, body?: { rows?: unknown[] } }>
    const rowOf = async (def: unknown, params: Record<string, unknown> = {}) => (await (def as [Fn])[0](params, {})).body?.rows?.[0]
    const scenarioList = async () => ((await rowOf(ScenariosService().get_index, { queryString: {} })) as { scenarios: { id: string }[] }).scenarios.map(p => p.id)
    // Global layers (global.*; not subject to region disabling) are excluded from the count (checked in global_scenarios.ts)
    const regional = (id: string) => !id.startsWith("global.")
    const snapshot = async () => ({
        current: CurrentRegions(),
        packs: ActivePacks().map(p => p.manifest.id),
        normalizers: ids(Normalizers()),
        code_keys: ids(CodeKeys()).filter(regional),
        grids: ids(Grids()).filter(regional),
        srid_providers: SridProviders().length,
        srid_options: SridOptions().length,
        readers: ids(Readers()),
        scenarios: Scenarios().filter(p => regional(p.id)).length,
        scenario_entries: ScenarioEntries().filter(e => regional(e.scenario.id)).length,
        column_presets: ColumnPresets().length,
        references: ids(References()).filter(regional),
        geocoders: ids(Geocoders()),
        bboxes: RegionBBoxes(),
        encodings: RegionEncodings(),
        fallback_encoding: FallbackEncoding(),
        plan_geocode: reasonsOf(geocodePlan(undefined)),
        plan_scenario: reasonsOf(scenarioPlan("jp.ksj.n03")),
        json_schema_has_jp: JSON.stringify(ImportPlanJsonSchema()).includes("\"jp."),
        get_scenarios: (await scenarioList()).filter(regional),
    })
    const all = await snapshot()
    UseActiveRegions(() => [])
    const none = await snapshot()
    UseActiveRegions(() => ["jp"])
    const jp = await snapshot()

    // api: regions in app.yaml (UseAppRegions). Rewriting it takes effect directly; if absent, KAZAMAP_DEFAULT_REGIONS
    const savedEnv = process.env.KAZAMAP_DEFAULT_REGIONS
    process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-plugins-regions-"))
    process.env.KAZAMAP_DEFAULT_REGIONS = "jp"
    UseAppRegions()
    const app = {
        no_app_yaml_env_jp: CurrentRegions(),
        ...(PutConfig("app", { regions: [] }) ? { regions_empty: CurrentRegions(), normalizers: ids(Normalizers()) } : {}),
        ...(PutConfig("app", { regions: ["jp", "zz"], default_locale: "en_US" }) ? { regions_jp_zz: CurrentRegions(), normalizers_jp: ids(Normalizers()) } : {}),
        defaults: await rowOf(SystemService().get_defaults),
    }
    DeleteConfig("app")
    app.defaults_without_app_yaml = await rowOf(SystemService().get_defaults)
    // Setup always writes regions (the default if absent) and checks the shape
    const setup = {
        with_regions_absent: WithRegions({ cors: false }),
        with_regions_empty: WithRegions({ cors: false, regions: [] }),
        check_ok: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", regions: ["jp", "us"], default_locale: "ja_JP" }),
        check_bad_regions: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", regions: "jp" }),
        check_bad_region_id: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", regions: ["JP"] }),
        check_bad_locale: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", default_locale: 1 }),
        check_view_ok: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", map: { default_view: { center: [133.2, 35.4], zoom: 11 } } }),
        check_bad_view: await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", map: { default_view: { zoom: 11 } } }),
    }
    if (savedEnv === undefined) { delete process.env.KAZAMAP_DEFAULT_REGIONS } else { process.env.KAZAMAP_DEFAULT_REGIONS = savedEnv }
    UseActiveRegions(() => null)

    result["active_regions"] = { all, none, jp, app, setup }
    check("地域を止めると取り込みの受け口・公開データ・推定が空になる",
        none.packs.length === 0 && !none.normalizers.length && !none.code_keys.length && !none.grids.length && !none.readers.length && none.scenarios === 0
        && none.scenario_entries === 0 && none.column_presets === 0 && !none.references.length && !none.geocoders.length && !none.bboxes.length && none.srid_providers === 0)
    check("地域を止めると文字コードの既定はコアのもの", none.fallback_encoding === "windows-1252" && all.fallback_encoding !== "windows-1252")
    check("地域を止めると jp のものを使う Plan は plugin_required",
        [none.plan_geocode, none.plan_scenario].every(r => JSON.stringify(r).includes("plugin_required")) && all.plan_geocode === "ok" && all.plan_scenario === "ok")
    check("JSON Schema の enum は書き出すときの地域", all.json_schema_has_jp && !none.json_schema_has_jp && jp.json_schema_has_jp)
    check("GET /scenarios は有効な地域のものだけ", none.get_scenarios.length === 0 && jp.get_scenarios.join() === all.get_scenarios.join() && all.get_scenarios.length > 0)
    check("jp を有効にすると、ビルドに入っているすべてと同じ", JSON.stringify({ ...jp, current: null }) === JSON.stringify({ ...all, current: null }))
    check("app.yaml の regions を書き換えればそのまま効く", JSON.stringify(app.no_app_yaml_env_jp) === "[\"jp\"]" && JSON.stringify(app.regions_empty) === "[]"
        && JSON.stringify(app.regions_jp_zz) === "[\"jp\"]" && !app.normalizers?.length && !!app.normalizers_jp?.length)
    check("GET /system/defaults は app.yaml の default_locale", (app.defaults as { locale?: unknown })?.locale === "en_US" && (app.defaults_without_app_yaml as { locale?: unknown })?.locale === null)
    check("セットアップ：regions が無ければ既定を書く・空はそのまま", JSON.stringify(setup.with_regions_absent.regions) === "[\"jp\"]" && JSON.stringify(setup.with_regions_empty.regions) === "[]")
    check("セットアップ：regions・default_locale の形を確かめる", setup.check_ok === true && setup.check_bad_regions === "invalid_parameter"
        && setup.check_bad_region_id === "invalid_parameter" && setup.check_bad_locale === "invalid_parameter"
        && setup.check_view_ok === true && setup.check_bad_view === "invalid_parameter")
}

// Warnings from narrowing and disabling (the core plugins.ts had them as a continuation of load.warnings)
result["warnings"] = warnings

if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    process.exit(1)
}
compareGolden(path.join(HERE, "plugins_jp.golden.json"), result)
