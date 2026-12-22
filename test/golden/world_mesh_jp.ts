// Golden test comparing world grid square codes (core shared/plugin/global/world_mesh.ts) with Japan's regional mesh (jp.mesh). No DB.
// Split out of the core world_mesh.ts (which runs without a pack): the parts that read jp.mesh.
//
// - "20" + a Japanese regional mesh code covers the same extent as jp.mesh; and the reverse (center of a Japanese mesh -> 20 + the Japanese code)
// - The jp.mesh SQL (DuckDB macro kz_jp_mesh_polygon) also reads full-width-space separators (same as JS)
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/world_mesh_jp.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "../../../../api/test/golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "world_mesh_jp.golden.json")

const { WorldMeshBounds, WorldMeshCode, WORLD_MESH_LEVELS } = await import("../../../../shared/plugin/global/world_mesh")
const { MeshBounds } = await import("../../jp/shared/mesh")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { IngestMacrosSql } = await import("../../../../shared/ingest/duckdb_types")

type Bounds = { minX: number, minY: number, maxX: number, maxY: number }

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}
const round = (v: number) => Math.round(v * 1e9) / 1e9
const roundBounds = (b: Bounds | null) => b && { minX: round(b.minX), minY: round(b.minY), maxX: round(b.maxX), maxY: round(b.maxY) }
const sameBounds = (a: Bounds | null, b: Bounds | null, eps = 1e-12) =>
    a === null || b === null ? a === b : (["minX", "minY", "maxX", "maxY"] as const).every(k => Math.abs(a[k] - b[k]) <= eps)

// ------------------------------------------------------------------ 1. "20" + regional mesh = same extent as jp.mesh

const JP_CODES = ["5339", "533945", "53394511", "533945111", "5339451114", "53394511142", "6841", "3036", "362412", "3927", "45412736"]
const jpPairs = JP_CODES.map(c => ({ jp: c, world: `20${c}`, jpBounds: MeshBounds(c), worldBounds: WorldMeshBounds(`20${c}`) }))
result["1 20＋地域メッシュ ＝ jp.mesh"] = jpPairs.map(p => ({ jp: p.jp, world: p.world, jp_bounds: roundBounds(p.jpBounds), same: p.jpBounds !== null && sameBounds(p.jpBounds, p.worldBounds) }))
for (const p of jpPairs) { check(`1 ${p.world} が jp.mesh ${p.jp} と同じ範囲`, p.jpBounds !== null && sameBounds(p.jpBounds, p.worldBounds)) }
// Reverse: a point inside a Japanese mesh -> the world grid square code is 20 + the Japanese code
for (const p of jpPairs) {
    const b = p.jpBounds!
    const lv = WORLD_MESH_LEVELS.find(l => l.digits === p.world.length)!.level
    check(`1 ${p.jp} の中心 → ${p.world}`, WorldMeshCode((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, lv) === p.world)
}

// ------------------------------------------------------------------ 2. The jp.mesh SQL also reads full-width-space separators

const { instance, connection: duck } = await OpenIngestDuckDB()
for (const sql of IngestMacrosSql()) { await duck.run(sql) }
const jpSpaced = (await duck.runAndReadAll(`SELECT ST_XMin(g) AS minX, ST_YMin(g) AS minY, ST_XMax(g) AS maxX, ST_YMax(g) AS maxY FROM (SELECT kz_jp_mesh_polygon('5339　4611') AS g)`))
    .getRowObjectsJS()[0] as Record<string, number | null>
const jpSpacedJs = MeshBounds("5339　4611")
const jpSpacedSql = jpSpaced.minX === null ? null : { minX: jpSpaced.minX!, minY: jpSpaced.minY!, maxX: jpSpaced.maxX!, maxY: jpSpaced.maxY! }
result["2 jp.mesh の全角スペース"] = { js: roundBounds(jpSpacedJs), sql: roundBounds(jpSpacedSql) }
check("2 jp.mesh の全角スペース：JS と SQL が同じ", jpSpacedJs !== null && jpSpacedSql !== null && sameBounds(jpSpacedJs, jpSpacedSql))
duck.closeSync()
instance.closeSync()

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures.slice(0, 50))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
