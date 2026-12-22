// Golden test that writes the comments of the style export (core shared/style/export) in the language pack ja_jp's translations (texts.ja_JP.styleExportCode). No DB.
// Split out of the core style_export.ts (which runs without a pack; languages without translations use English): the part that checks the ja_jp translations.
//
// - The ja_jp translations have every key and placeholder
// - Japanese comments when the Flutter and React Native code examples are made into separate files
// - Japanese comments in the CartoCSS .mss; line breaks in names become spaces
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/style_export_jp.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "style_export_jp.golden.json")

const { BuildCartoCss, BuildCodeSample, BuildMapboxStyle, BuildMaplibreStyle, CODE_SDKS, CODE_TEXTS, CodeTextsFor } = await import("../../../../shared/style/export")
type ExportOptions = Parameters<typeof BuildMaplibreStyle>[1]
type ExportLayer = Parameters<typeof BuildCartoCss>[0] extends infer T ? T extends { kind: "layer", layer: infer L } ? L : never : never
type KazaLayer = ExportLayer["style"][number]
type CodeSdk = keyof typeof CODE_SDKS

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const result: Record<string, unknown> = {}

// Same input as the core style_export.ts (only the difference in translations is checked)
const OPTIONS: ExportOptions = {
    origin: "https://kazamap.example.com",
    glyphs: "/fonts/{fontstack}/{range}.pbf",
    fonts: { served: ["Noto Sans Regular", "Noto Sans CJK JP Regular"], fallback: "Noto Sans CJK JP Regular" },
    platform: "web",
    meta: { version: "0.0.0-test", exported_at: "2026-10-21T00:00:00.000Z" },
}
const layerOf = (uid: string, name: string, style: KazaLayer[], extra: Partial<ExportLayer> = {}): ExportLayer => ({
    uid, name, tile_url: `/tiles/${uid}/{z}/{x}/{y}.pbf?v=3`, source_layer: uid, style, drawable: true, ...extra,
} as ExportLayer)
const LINE = [{ id: "line", type: "line", color: "#d32f2f", width: 2 }] as KazaLayer[]
const POLY = [
    { id: "fill", type: "fill", color: "#1976d2", opacity: 0.6 },
    { id: "outline", type: "line", color: "#0d47a1", width: ["interpolate", ["linear"], ["zoom"], 5, 0.5, 12, 2] },
] as KazaLayer[]

// ------------------------------------------------------------------ 1 translation keys

const ja = CodeTextsFor("ja_JP")
check("1 ja_JP の訳はすべてのキー", Object.keys(CODE_TEXTS).every(k => ja[k as keyof typeof ja] !== CODE_TEXTS[k as keyof typeof CODE_TEXTS]))

// ------------------------------------------------------------------ 2 Flutter and React Native code examples (separate files + Japanese comments)

{
    const quoted = [{ id: "label", type: "symbol", textField: ["get", "name"] }, ...LINE] as KazaLayer[]
    const layers = [
        layerOf("CODE-1111-1111-1111", "it's '''\nkazamap", quoted),
        layerOf("PMTL-1111-1111-1111", "焼いたもの", POLY, { tile_url: "pmtiles:///pmtiles/PMTL/1.pmtiles" }),
    ]
    const items = layers.map(l => ({ uid: l.uid, visible: true, opacity: 1 }))
    const view = { center: [139.7, 35.68] as [number, number], zoom: 11.5, bearing: 10, pitch: 30 }
    const map = { kind: "map" as const, uid: "MAPC-0000-0000-0000", name: "コード例の地図\n2 行目", items, layers, view }
    const { platform: _platform, ...options } = OPTIONS
    const out: Record<string, unknown> = {}
    for (const sdk of Object.keys(CODE_SDKS) as CodeSdk[]) {
        const info = CODE_SDKS[sdk]
        const expected = info.platform === "mapbox" ? BuildMapboxStyle(map, options) : BuildMaplibreStyle(map, { ...options, platform: "native" })
        const file = BuildCodeSample(sdk, map, options, { styleFile: true, locale: "ja_JP" }).output
        check(`2 ${sdk}：別のファイルの JSON は同じ style`, !!file.style && same(JSON.parse(file.style.json), expected.output))
        check(`2 ${sdk}：日本語のコメント`, file.code.startsWith("// kazamap のスタイルの書き出し：コード例の地図 2 行目\n"))
        out[sdk] = { map_file_ja_JP: file.code.split("\n") }
    }
    result["2 コード例の日本語のコメント"] = out
}

// ------------------------------------------------------------------ 3 Japanese comments in the CartoCSS .mss

{
    const style = [{ id: "circle", type: "circle", color: "#000", blur: 1, filter: ["all", ["==", ["get", "a"], 1], ["within", { type: "Polygon", coordinates: [] }]] }] as KazaLayer[]
    const layer = layerOf("LANG-1111-1111-1111", "言語\n2 行目", style)
    const mss = BuildCartoCss({ kind: "layer", layer }, OPTIONS, { mapnik: "3.0.22", steps: 5, locale: "ja_JP" } as Parameters<typeof BuildCartoCss>[2]).output.mss
    check("3 日本語のコメント", mss.startsWith("/* 言語 2 行目：kazamap から CartoCSS に書き出したもの") && mss.includes("/* 言語 2 行目 · サブレイヤ 1（kz-LANG-circle） */")
        && mss.includes("/* 外した circle-blur：1 */") && mss.includes("/* filter から外した条件（描く地物が増えます）：[\"within\""))
    result["3 CartoCSS の日本語のコメント"] = { ja_JP: mss.split("\n") }
}

if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
