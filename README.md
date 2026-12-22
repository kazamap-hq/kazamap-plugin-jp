# kazamap-plugin-jp

The Japan packs for [kazamap](https://github.com/kazamap-hq/kazamap). This repository is a bundle (`kind: bundle`): it only lists the packs below, each in its own repository (git submodules), and holds the tests that need all three together (`test/`).

| Pack | Kind | What it has | Repository |
|---|---|---|---|
| `jp` | region | Code keys (local government codes, postal codes, the standard grid squares), public data scenarios (National Land Numerical Information, Japan Post, the Address Base Registry, e-Stat, JMA), readers for the GSI Fundamental Geospatial Data, the address geocoder (ABR), the region master `jp.area` (prefectures, municipalities, wards), GSI basemaps and the blank map, the Noto Sans CJK JP map font, prefectures for SRID scoring | `kazamap-plugin-jp-region` |
| `ja_jp` | language | The Japanese screens and guides, Japanese era dates, kana readings and `北緯・東経` coordinates in the map search, the Shift_JIS and EUC-JP encoding candidates, Japanese words in tables (total rows, minus signs, axis names), the M PLUS Rounded 1c screen font, the Japanese translations of the core READMEs | `kazamap-plugin-ja_jp` |
| `jp_crs` | crs | SRIDs: JGD2011, JGD2000 and the old Tokyo datum (lon/lat, the plane rectangular systems 1–19, UTM 51–55); hints from file names and text | `kazamap-plugin-jp_crs` |

## Use

Clone this repository with its submodules into kazamap's `plugins/` as `all_jp` (the folder name must be the bundle's id), then build kazamap as usual:

```bash
git clone --recurse-submodules https://github.com/kazamap-hq/kazamap-plugin-jp kazamap/plugins/all_jp
```

If you cloned without `--recurse-submodules`, the folders `jp`, `ja_jp` and `jp_crs` are empty; fetch them with:

```bash
cd kazamap/plugins/all_jp && git submodule update --init
```

To update later, pull the bundle and the packs it points to together:

```bash
cd kazamap/plugins/all_jp && git pull --recurse-submodules
```

To build with only these packs, set `KAZAMAP_PLUGINS=all_jp` in `stack/.env`. To have setup choose Japan by default, set `KAZAMAP_DEFAULT_REGIONS=jp` (setup otherwise guesses from the browser's language).

In import, the value readings and encodings of `ja_jp` and the coordinate systems of `jp_crs` are offered only while the region `jp` is chosen in setup (`regions` in `app.yaml`), so a build with other regions does not offer Shift_JIS or the Japanese coordinate systems.

## Check

From kazamap's `api` folder, for each pack (kazamap's `plugin-api/README.md`):

```bash
cd kazamap/api && for p in jp ja_jp jp_crs; do npx tsx ../plugin-api/check.ts ../plugins/all_jp/$p --official && npx tsx ../plugin-api/harness/run.ts ../plugins/all_jp/$p; done
```

The golden tests of a build with these packs (the pack's own tests and the core's tests whose output changes with the packs) run from the same folder. They need kazamap's test database and Redis (`api/.env`):

```bash
cd kazamap/api && ../plugins/all_jp/test/golden/run.sh
```

## Contributing

Pull requests are welcome here; see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 (the packs' code). The data they carry has its own terms (CC BY 4.0 for the region master, the GSI Content Terms of Use for the basemap styles, the SIL Open Font License for the screen font); see `jp/NOTICE` and `ja_jp/data/ui_fonts/OFL.txt`. The public data they import is under each publisher's terms, shown in the import screen.
