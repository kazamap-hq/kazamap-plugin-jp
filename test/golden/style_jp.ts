// Golden test of the map settings (map in app.yaml -> GET /system/map) and font choice by locale in a build with the Japan pack (jp). No DB.
// Split out of the core style.ts (the font section, which runs without a pack, with no default region): the case where the default region is jp.
//
// - With default region jp (KAZAMAP_DEFAULT_REGIONS=jp, the Japanese compose style) the jp basemaps and fonts appear, and the default for ja_JP is Noto Sans CJK JP
// - Emptying regions in app.yaml leaves the core only; narrowing with map.fonts; custom fonts
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/style_jp.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "style_jp.golden.json")

const { DefaultFontFor, ServedFonts } = await import("../../../../shared/types/map")
const { BuiltinFonts } = await import("../../../../shared/plugin/registry")
const { ResolveMapSettings } = await import("@src/service/system")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const saved = process.env.KAZAMAP_DEFAULT_REGIONS
process.env.KAZAMAP_DEFAULT_REGIONS = "jp"
const settings = {
    omitted: ResolveMapSettings({}),
    no_regions: ResolveMapSettings({ regions: [] }),
    subset: ResolveMapSettings({ map: { fonts: ["noto_sans", "unknown_font"], default_font: "noto_sans_cjk_jp", glyphs: "https://glyphs.example/{fontstack}/{range}.pbf" } }),
    custom: ResolveMapSettings({ map: { fonts: [{ id: "mine", label: { ja_JP: "自前" }, fonts: ["My Font Regular"] }, "noto_sans_cjk_jp"], default_font: "noto_sans_cjk_jp" } }),
}
if (saved === undefined) { delete process.env.KAZAMAP_DEFAULT_REGIONS } else { process.env.KAZAMAP_DEFAULT_REGIONS = saved }
const pick = (s: typeof settings.omitted) => ({
    glyphs: s.glyphs,
    fonts: s.fonts.map(f => f.id),
    default_font: s.default_font,
    served: ServedFonts(s),
    basemaps: s.basemaps.map(b => b.id),
    ja_JP: DefaultFontFor(s, "ja_JP"),
    en_US: DefaultFontFor(s, "en_US"),
})

check("09 省略なら組み込みすべて・ja_JP の既定は CJK JP・en_US は Noto Sans",
    settings.omitted.fonts.length === BuiltinFonts(["jp"]).length
    && DefaultFontFor(settings.omitted, "ja_JP") === "Noto Sans CJK JP Regular" && DefaultFontFor(settings.omitted, "en_US") === "Noto Sans Regular")
check("36 地域を止めると、そのパックのベースマップ・書体は出ない（コアだけ）",
    same(settings.no_regions.basemaps.map(b => b.id), ["openfreemap_positron", "openfreemap_liberty", "openfreemap_bright", "openfreemap_dark", "openfreemap_fiord", "osm", "osm_dark", "s2cloudless_2016"])
    && same(settings.no_regions.fonts.map(f => f.id), ["noto_sans"]) && DefaultFontFor(settings.no_regions, "ja_JP") === "Noto Sans Regular")
check("36 省略なら既定の地域（jp）のものが出る",
    settings.omitted.basemaps.some(b => b.id === "gsi_pale") && settings.omitted.fonts.some(f => f.id === "noto_sans_cjk_jp"))

if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, { settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, pick(v)])) })
