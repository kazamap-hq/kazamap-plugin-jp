// Samples that rewrite the Japan pack (jp) for diff mode (the core plugin-api/harness/snapshot_cases.ts).
// It is NG if the string to replace is not found in jp (when jp is changed, fix the replacement target of the sample too). Split out of the core harness.
//
//   cd api && npx tsx ../plugin-api/harness/snapshot_cases.ts ../plugins/all_jp/test/harness/snapshot_cases_jp.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import type { SnapshotCase } from "../../../../plugin-api/harness/snapshot_cases"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PACK_DIR = path.resolve(HERE, "../../jp")

const NEW_SCENARIO = `    statTable({
        table: "T001099", id: "population_copy", name: "男女別人口総数及び世帯総数", bytes: 42_396,
        title: { ja_JP: "見本の写し", en_US: "Sample copy" },
        columns: [
            { label: "人口総数", name: "population" },
        ],
    }),
`

export const CASES: SnapshotCase[] = [
    // L0
    { name: "d1 変わったものなし", level: 0, expect: [], full: false },
    { name: "d2 README を足す", current: [{ file: "README.md", write: "# jp\n" }], level: 0, expect: [{ level: 0, text: "README.md" }] },
    { name: "d3 コントラクトテストの見本を足す（.md 以外は L1。下読み D-8）", current: [{ file: "test/samples/extra.csv", write: "a,b\n1,2\n" }], level: 1, expect: [{ level: 1, text: "test/samples/extra.csv" }] },
    { name: "d4 コメントだけ", current: [{ file: "shared/code_keys.ts", from: "export const NormalizePostalCode", to: "// 見本のコメント\nexport const NormalizePostalCode" }], level: 0, expect: [{ level: 0, text: "Comments, whitespace or types only" }] },
    // L1
    { name: "d5 シナリオの題名", current: [{ file: "shared/scenarios.ts", from: `ja_JP: "行政区域（N03）"`, to: `ja_JP: "行政区域（N03・見本）"` }], level: 1, expect: [{ level: 1, text: "scenarios/jp.ksj.n03" }] },
    { name: "d6 取得の URL を同じホストの別のパスに", current: [{ file: "shared/scenarios.ts", from: "${N03_BASE}/${N03_STEM}_GML.zip", to: "${N03_BASE}/x/${N03_STEM}_GML.zip" }], level: 1, expect: [{ level: 1, text: "scenarios/jp.ksj.n03" }], absent: ["New host"] },
    { name: "d7 シナリオを既存の関数の呼び出しで足す（open）", current: [{ file: "shared/estat.ts", from: "    BOUNDARY,\n", to: `    BOUNDARY,\n${NEW_SCENARIO}` }], level: 1, expect: [{ level: 1, text: "scenarios/jp.estat.census2020_population_copy" }], absent: ["changed function"] },
    { name: "d8 関数の外のデータの表", current: [{ file: "shared/jma.ts", from: `kana: text("code", "name", "namekana")`, to: `kana: text("code", "name", "namekana2")` }], level: 1, expect: [{ level: 1, text: "Data in code" }], absent: ["changed function"] },
    { name: "d9 マニフェストのバージョン", current: [{ file: "kazamap-plugin.json", from: `"version": "0.1.0"`, to: `"version": "0.1.1"` }], level: 1, expect: [{ level: 1, text: "manifest/version" }] },
    { name: "d10 地域のマスターの行", current: [{ file: "data/masters/jp_area.jsonl", from: `"ja_JP":"北海道"`, to: `"ja_JP":"北海道（見本）"` }], level: 1, expect: [{ level: 1, text: "data/masters/jp_area.jsonl" }] },
    // L2
    { name: "d11 取得のホストを足す", current: [{ file: "shared/scenarios.ts", from: `hosts: ["nlftp.mlit.go.jp"],`, to: `hosts: ["nlftp.mlit.go.jp", "evil.example.com"],` }], level: 2, expect: [{ level: 2, text: "evil.example.com" }] },
    { name: "d12 リンクにだけあったホストを取得に（判断 4-C）", current: [{ file: "shared/scenarios.ts", from: `hosts: ["nlftp.mlit.go.jp"],`, to: `hosts: ["nlftp.mlit.go.jp", "www.maff.go.jp"],` }], level: 2, expect: [{ level: 2, text: "fetched by the api" }] },
    { name: "d13 ベースマップのタイルをリンクにだけあったホストへ", current: [{ file: "shared/index.ts", from: "https://cyberjapandata.gsi.go.jp/xyz/pale/", to: "https://maps.gsi.go.jp/xyz/pale/" }], level: 2, expect: [{ level: 2, text: "fetched by users' browsers" }] },
    { name: "d14 共有のホストの別の持ち主（書体）", current: [{ file: "data/fonts.json", from: "raw.githubusercontent.com/notofonts/noto-cjk", to: "raw.githubusercontent.com/someone/noto-cjk" }], level: 2, expect: [{ level: 2, text: "raw.githubusercontent.com/someone/noto-cjk" }] },
    { name: "d15 正規化の SQL", current: [{ file: "shared/normalize.ts", from: `sql: "kz_jp_estat_value({value})"`, to: `sql: "trim(kz_jp_estat_value({value}))"` }], level: 2, expect: [{ level: 2, text: "trim(kz_jp_estat_value" }] },
    { name: "d16 ライセンスの区分を変える（関数の外のデータ）", current: [{ file: "shared/guides.ts", from: `licenseClass: "commercial_ok",`, to: `licenseClass: "open",` }], level: 2, expect: [{ level: 2, text: "License class" }], absent: ["changed function"] },
    { name: "d17 メンテナ", current: [{ file: "kazamap-plugin.json", from: `"github": "tasukaz"`, to: `"github": "someone"` }], level: 2, expect: [{ level: 2, text: "Maintainers" }] },
    {
        name: "d17b 作成済みの白地図を指す",
        current: [{ file: "shared/index.ts", from: `        style: "data/basemaps/jp_blank.json",`, to: `        style: "data/basemaps/jp_blank.json",\n        prebuilt: { url: "https://github.com/someone/maps/releases/download/v1/jp_blank.json", sha256: "${"0".repeat(64)}", bytes: 1 },` }],
        level: 2, expect: [{ level: 2, text: "Ready-made basemap" }, { level: 2, text: "github.com/someone/maps" }],
    },
    // L3
    { name: "d16b ライセンスの区分を関数の中で変える（判断 4-B で L3）", current: [{ file: "shared/estat.ts", from: `licenseClass: "open" as const`, to: `licenseClass: "share_alike" as const` }], level: 3, expect: [{ level: 3, text: "shared/estat.ts: estat" }, { level: 2, text: "License class" }] },
    { name: "d18 関数の中を変える", current: [{ file: "shared/code_keys.ts", from: `if (/^[0-9]{6}$/.test(s)) { return "0" + s }`, to: `if (/^[0-9]{6}$/.test(s)) { return "0" + s.trim() }` }], level: 3, expect: [{ level: 3, text: "shared/code_keys.ts: NormalizePostalCode" }] },
    { name: "d19 関数の中の文字列だけ（判断 4-B）", current: [{ file: "shared/code_keys.ts", from: `if (/^[0-9]{6}$/.test(s)) { return "0" + s }`, to: `if (/^[0-9]{6}$/.test(s)) { return "00" + s }` }], level: 3, expect: [{ level: 3, text: "NormalizePostalCode" }] },
    {
        name: "d20 新しい抜け道の候補",
        current: [{ file: "shared/code_keys.ts", from: "export const NormalizePostalCode", to: "export const KzSample = (o: Record<string, string>, k: string) => o[k]\nexport const NormalizePostalCode" }],
        level: 3, expect: [{ level: 3, text: "New possible escape route" }, { level: 3, text: "KzSample" }],
    },
    { name: "d21 関数の外で新しい呼び出し", current: [{ file: "shared/jma.ts", from: `kana: text("code", "name", "namekana")`, to: `kana: text("code", "name", "namekana".toUpperCase())` }], level: 3, expect: [{ level: 3, text: "expressions outside functions" }] },
    // L4
    { name: "d22 shared の外のコード（tools/）", current: [{ file: "tools/masters/build.mts", from: "\n", to: "\n// 見本\n" }], level: 4, expect: [{ level: 4, text: "tools/masters/build.mts" }] },
    { name: "d23 CI の設定を足す", current: [{ file: ".github/workflows/x.yml", write: "on: push\n" }], level: 4, expect: [{ level: 4, text: ".github/workflows/x.yml" }] },
    { name: "d24 package.json を足す", current: [{ file: "package.json", write: "{}\n" }], level: 4, expect: [{ level: 4, text: "package.json" }] },
    { name: "d25 シンボリックリンク", current: [{ symlink: "data/link", target: "/etc/passwd" }], level: 4, expect: [{ level: 4, text: "Symbolic link" }] },
    // Guides, docs, symlinks, fonts and path-escape cases
    { name: "d44 手引きを足す（D-3）", current: [{ file: "guides/ja_JP/getting-started.md", write: "# x\n" }], level: 2, expect: [{ level: 2, text: "Guide" }] },
    { name: "d45 文書の .md は L0", current: [{ file: "docs/notes.md", write: "# x\n" }], level: 0, expect: [{ level: 0, text: "docs/notes.md" }] },
    { name: "d46 docs/ の html は L1（D-8）", current: [{ file: "docs/index.html", write: "<script>1</script>" }], level: 1, expect: [{ level: 1, text: "docs/index.html" }] },
    { name: "d47 書体の原本を同じ持ち主の下で差し替える（D-4）", current: [{ file: "data/fonts.json", from: "08bf14b0ab87a2141123f178b3164827a5d35c744022488ae41cc5d314803fae", to: "0000000000000000000000000000000000000000000000000000000000000000" }], level: 2, expect: [{ level: 2, text: "Font source" }] },
    { name: "d48 リンクの向き先だけを変える（D-8）", base: [{ symlink: "data/link", target: "/tmp/a" }], current: [{ symlink: "data/link", target: "/etc/passwd" }], level: 4, expect: [{ level: 4, text: "Symbolic link" }] },
    { name: "d49 パスの %2f で別の持ち主へ（D-8）", current: [{ file: "data/fonts.json", from: "raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004", to: "raw.githubusercontent.com/notofonts/noto-cjk/..%2f..%2fevil%2fr/Sans2.004" }], level: 2, expect: [{ level: 2, text: "%2f" }] },
    // Guides/ directory case variants and font license changes
    { name: "d50 Guides/（大文字）も手引き", current: [{ file: "Guides/ja_JP/a.md", write: "# x\n" }], level: 2, expect: [{ level: 2, text: "Guide" }] },
    { name: "d51 書体のライセンスを変える", current: [{ file: "data/fonts.json", from: "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2", to: "1111111111111111111111111111111111111111111111111111111111111111" }], level: 2, expect: [{ level: 2, text: "Font license" }] },
    { name: "d26 検査に落ちる", current: [{ file: "shared/code_keys.ts", from: "export const NormalizePostalCode", to: "export const KzBad = () => globalThis\nexport const NormalizePostalCode" }], level: 4, expect: [{ level: 4, text: "Failed checks" }] },
    { name: "d27 基準を読めない（判断 4-A）", base: [{ file: "shared/code_keys.ts", from: "export const NormalizePostalCode", to: "export const KzBad = () => globalThis\nexport const NormalizePostalCode" }], level: 4, expect: [{ level: 4, text: "Base cannot be read" }], full: true },
    { name: "d28 基準にパックが無い（git の ref。新しいパック）", ref: "9c47c57d~1", level: 4, expect: [{ level: 2, text: "new pack" }, { level: 3, text: "NormalizePostalCode" }] },
    { name: "d29 パックのリポジトリ（git の直下）で --base HEAD", ownRepo: true, current: [{ file: "shared/scenarios.ts", from: `hosts: ["nlftp.mlit.go.jp"],`, to: `hosts: ["nlftp.mlit.go.jp", "evil.example.com"],` }], level: 2, expect: [{ level: 2, text: "evil.example.com" }] },
    // Cases that close holes found in review: swapping an item's function, swapping import aliases and similar
    { name: "d30 項目の関数を既存の別の関数にすり替える（R-1）", current: [{ file: "shared/code_keys.ts", from: "normalize: NormalizeMunicipalityCode,", to: "normalize: NormalizeSmallAreaCode," }], level: 3, expect: [{ level: 3, text: "codeKeys/jp.municipality" }] },
    { name: "d31 import の別名を入れ替える（R-1）", current: [{ file: "shared/index.ts", from: `import { FGD_DEM_READER, FGD_READER } from "./fgd"`, to: `import { FGD_DEM_READER as FGD_READER, FGD_READER as FGD_DEM_READER } from "./fgd"` }], level: 3, expect: [{ level: 3, text: "import/export" }] },
    { name: "d32 JS の関数だけが読む関数の外の表（R-2）", current: [{ file: "shared/fgd.ts", from: `GCP: "測量の基準点",`, to: `GCP: "測量の基準点（見本）",` }], level: 3, expect: [{ level: 3, text: "Data read by functions" }] },
    { name: "d33 .npmrc を足す（R-3）", current: [{ file: ".npmrc", write: "registry=https://evil.example/\n" }], level: 4, expect: [{ level: 4, text: ".npmrc" }] },
    { name: "d34 tsconfig.json を足す（R-3）", current: [{ file: "tsconfig.json", write: "{}\n" }], level: 4, expect: [{ level: 4, text: "tsconfig.json" }] },
    { name: "d35 ほかの言語のスクリプト（R-3）", current: [{ file: "tools/x.py", write: "print(1)\n" }], level: 4, expect: [{ level: 4, text: "tools/x.py" }] },
    { name: "d36 エディタが開いたときに動かすもの（R-3）", current: [{ file: ".vscode/tasks.json", write: "{}\n" }], level: 4, expect: [{ level: 4, text: ".vscode/tasks.json" }] },
    // Basemap styles (data/styles). The content is data (L1), but a new host to fetch from is L2
    { name: "d37 スタイルの色", current: [{ file: "data/styles/gsi_vector_pale.json", from: `"name": "地理院ベクトル（淡色）"`, to: `"name": "地理院ベクトル（淡色・見本）"` }], level: 1, expect: [{ level: 1, text: "data/styles/gsi_vector_pale.json" }], absent: ["New host"] },
    { name: "d38 スタイルの書体を別のホストへ", current: [{ file: "data/styles/gsi_vector_pale.json", from: "https://gsi-cyberjapan.github.io/optimal_bvmap/glyphs/", to: "https://evil.example.com/glyphs/" }], level: 2, expect: [{ level: 2, text: "evil.example.com" }] },
    { name: "d40 ベースマップの url を同じオリジンの api に", current: [{ file: "shared/index.ts", from: `url: "https://gsi-cyberjapan.github.io/optimal_bvmap/style/std.json"`, to: `url: "/api/tables"` }], level: 4, expect: [{ level: 4, text: "Failed checks" }] },
    { name: "d41 ベースマップの url をパックのスタイルに", current: [{ file: "shared/index.ts", from: `url: "https://gsi-cyberjapan.github.io/optimal_bvmap/style/std.json"`, to: `url: "/basemaps/jp/gsi_vector_pale.json"` }], level: 1, expect: [{ level: 1, text: "basemaps/gsi_vector_std" }], absent: ["Failed checks"] },
    // Brightness and highlight colors are data. Colors of the wrong shape fail the check
    { name: "d42 ベースマップの明るさと強調の色", current: [{ file: "shared/index.ts", from: `tone: "imagery",`, to: `tone: "dark", colors: { active: "#FF0000", palette: ["#00FF00", "#0000FF"] },` }], level: 1, expect: [{ level: 1, text: "basemaps/gsi_photo" }], absent: ["Failed checks"] },
    { name: "d43 ベースマップの強調の色が #rrggbb でない", current: [{ file: "shared/index.ts", from: `tone: "imagery",`, to: `tone: "imagery", colors: { active: "red" },` }], level: 4, expect: [{ level: 4, text: "Failed checks" }] },
    { name: "d39 スタイルの検査に落ちる（http）", current: [{ file: "data/styles/gsi_vector_dark.json", from: "pmtiles://https://cyberjapandata", to: "pmtiles://http://cyberjapandata" }], level: 4, expect: [{ level: 4, text: "Failed checks" }] },
]

