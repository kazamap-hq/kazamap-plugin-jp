// Samples for the Basic Map Information (Kiban Chizu Joho) golden tests (shared by fgd.ts and rasters.ts).
// Built here to match the shape of the "Basic Map Information download data file specification" (the real files need a login to download).
// The description directly under Dataset is the real gml:description / gml:name.

export const FGD_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<Dataset xsi:schemaLocation="http://fgd.gsi.go.jp/spec/2008/FGD_GMLSchema FGD_GMLSchema.xsd" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns="http://fgd.gsi.go.jp/spec/2008/FGD_GMLSchema" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" gml:id="Dataset1">
<gml:description>基盤地図情報メタデータ ID=fmdid:15-3101</gml:description>
<gml:name>基盤地図情報ダウンロードデータ（GML版）</gml:name>
`
export const FGD_TAIL = "</Dataset>\n"

/**
 * DEM (5 m mesh shape): 4 columns x 3 rows. The values before startPoint and the last one are missing. -9999. means no data (inland water, sea).
 * lower / upper are "latitude longitude".
 */
export const FgdDemXml = (lower = "35.0 139.0", upper = "35.003 139.004", startPoint = "1 0", srsName = "fguuid:jgd2011.bl") => FGD_HEAD + `<DEM gml:id="DEM001">
<fid>fgoid:10-00200-11-5339-45-dem5a</fid>
<type>5mメッシュ（数値地形）</type>
<mesh>53394545</mesh>
<coverage gml:id="DEM002">
<gml:boundedBy><gml:Envelope srsName="${srsName}">
<gml:lowerCorner>${lower}</gml:lowerCorner>
<gml:upperCorner>${upper}</gml:upperCorner>
</gml:Envelope></gml:boundedBy>
<gml:gridDomain><gml:Grid gml:id="DEM003" dimension="2"><gml:limits><gml:GridEnvelope>
<gml:low>0 0</gml:low>
<gml:high>3 2</gml:high>
</gml:GridEnvelope></gml:limits><gml:axisLabels>x y</gml:axisLabels></gml:Grid></gml:gridDomain>
<gml:rangeSet><gml:DataBlock>
<gml:rangeParameters><gml:QuantityList uom="DEM構成点"></gml:QuantityList></gml:rangeParameters>
<gml:tupleList>
地表面,10.5
地表面,11.25
内水面,-9999.
地表面,12.
表層面,13.5
地表面,14.
海水面,-9999.
地表面,15.75
地表面,16.
地表面,17.25
</gml:tupleList>
</gml:DataBlock></gml:rangeSet>
<gml:coverageFunction><gml:GridFunction>
<gml:sequenceRule order="+x-y">Linear</gml:sequenceRule>
<gml:startPoint>${startPoint}</gml:startPoint>
</gml:GridFunction></gml:coverageFunction>
</coverage>
</DEM>
` + FGD_TAIL
