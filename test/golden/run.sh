#!/usr/bin/env bash
# Golden tests for a build with the Japan pack (all_jp: jp, ja_jp, jp_crs).
# Run from the api directory of a checkout of the core (kazamap); DuckDB, PG and the tsconfig paths of the core api are used:
#
#   cd kazamap/api && ../plugins/all_jp/test/golden/run.sh
#
# 1. Builds the core shared/plugins.gen.ts with KAZAMAP_PLUGINS=all_jp (restored afterwards by gen.mjs without arguments; the packs shown in the dev screen change temporarily too)
# 2. Pack contract tests (3 harness runs), plus samples of the diff mode and the basemap style
# 3. The pack's own golden tests (*.ts in this directory)
# 4. The core golden tests whose results change with the pack (imports, import_assist, sync, tables_geometry, fonts, ai_write_tools,
#    date_format, geocode_search, geocode_places), compared with the expected results here by passing this directory as
#    KAZAMAP_GOLDEN_PACK_DIR
#
# DB and Redis are the same as the core golden tests (GOLDEN_SUPERUSER_URL and GOLDEN_REDIS_URL in api/.env). Tests run one at a time (lock in the core common.ts).
# On a failure it stops there (with GOLDEN_KEEP_GOING=1 it runs to the end and lists the failures).
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACK="$(cd "$HERE/../.." && pwd)"
if [ ! -f package.json ] || [ ! -f ../plugin-api/gen.mjs ]; then
    echo "[GOLDEN] 本体の api のディレクトリから回す：cd kazamap/api && ../plugins/all_jp/test/golden/run.sh" >&2
    exit 2
fi
if [ ! -d "$PACK/jp" ] || [ ! -d "$PACK/ja_jp" ] || [ ! -d "$PACK/jp_crs" ]; then
    echo "[GOLDEN] $PACK に jp・ja_jp・jp_crs が無い（git submodule update --init）" >&2
    exit 2
fi

restore() { node ../plugin-api/gen.mjs >/dev/null || echo "[GOLDEN] gen.mjs で戻せなかった。node ../plugin-api/gen.mjs を流すこと" >&2; }
trap restore EXIT

KAZAMAP_PLUGINS=all_jp node ../plugin-api/gen.mjs || exit 1

failed=()
step() {
    echo "[GOLDEN] ---- $*"
    if ! "$@"; then
        failed+=("$*")
        if [ "${GOLDEN_KEEP_GOING:-}" != "1" ]; then
            echo "[GOLDEN] 落ちた：$*" >&2
            exit 1
        fi
    fi
}

# 2. Harness
step npx tsx ../plugin-api/harness/run.ts "$PACK/jp"
step npx tsx ../plugin-api/harness/run.ts "$PACK/ja_jp"
step npx tsx ../plugin-api/harness/run.ts "$PACK/jp_crs"
step npx tsx ../plugin-api/harness/basemap_style_cases.ts "$PACK/jp"
step npx tsx ../plugin-api/harness/snapshot_cases.ts "$PACK/test/harness/snapshot_cases_jp.ts"

# 3. The pack's own golden tests
for t in plugins_jp world_mesh_jp style_jp style_export_jp ingest_ja preread series_preread fgd code_join geocode data_export_regions; do
    step npx tsx "$HERE/$t.ts"
done
# Needs GDAL (gdal_translate / gdalinfo); skipped if absent
if command -v gdal_translate >/dev/null && command -v gdalinfo >/dev/null; then
    step npx tsx "$HERE/rasters_fgd_dem.ts"
else
    echo "[GOLDEN] GDAL が無いので rasters_fgd_dem.ts を飛ばす"
fi

# 4. Core golden tests (expected results are in this directory)
for t in imports import_assist sync tables_geometry fonts ai_write_tools date_format geocode_search geocode_places; do
    step env KAZAMAP_GOLDEN_PACK_DIR="$HERE" npx tsx "test/golden/$t.ts"
done

if [ ${#failed[@]} -gt 0 ]; then
    echo "[GOLDEN] 落ちたもの：" >&2
    printf '  - %s\n' "${failed[@]}" >&2
    exit 1
fi
echo "[GOLDEN] all_jp：すべて通った"
