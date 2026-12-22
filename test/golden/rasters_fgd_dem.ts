// Golden test that imports the Basic Map Information (Kiban Chizu Joho) DEM (the Japan pack's reader jp.fgd_dem) as a raster.
// Split out of the core rasters.ts (which runs without a pack). Setup and helpers are in the core api/test/golden/rasters_setup.ts.
// Lays the meshes out as EHdr and then makes an EPSG:3857 COG (the layout is done in fgd.ts). Needs GDAL (gdal_translate / gdalinfo).
//
//   cd api && KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs && npx tsx ../plugins/all_jp/test/golden/rasters_fgd_dem.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { SYSTEM_SCHEMA, compareGolden } from "../../../../api/test/golden/common"
import { admin, ingest, rasterPlan, result, WithRasters, zip } from "../../../../api/test/golden/rasters_setup"
import { FgdDemXml } from "./fgd_samples"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "rasters_fgd_dem.golden.json")

await WithRasters(async () => {
    result["取り込み"] = {
        "基盤地図情報の DEM（東西の 2 メッシュ・中の zip。JGD2011 の緯度経度 → 3857 の COG）": await ingest(
            rasterPlan("PackDLMap.zip", { format: "fgd_dem", name: "DEM5A" }), "PackDLMap.zip",
            zip({
                "FG-GML-5339-45-DEM5A-20161001.xml": FgdDemXml(),
                "FG-GML-5339-46-DEM5A-20161001.zip": zip({ "FG-GML-5339-46-DEM5A-20161001.xml": FgdDemXml("35.0 139.004", "35.003 139.008", "0 0") }),
            }),
        ),
        "失敗：基盤地図情報の DEM の種類が無い": await ingest(
            rasterPlan("PackDLMap.zip", { format: "fgd_dem", source: { type: "upload", filename: "PackDLMap.zip", entry: "DEM10B" } }), "PackDLMap.zip",
            zip({ "FG-GML-5339-45-DEM5A-20161001.xml": FgdDemXml() }),
        ),
        "台帳に載るのは成功したものだけ": (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.rasters_live`)).rows[0].n,
    }
})

compareGolden(GOLDEN_PATH, result)
