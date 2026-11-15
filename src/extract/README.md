# src/extract — Identificació d'elements en escanejos LiDAR

Mòdul aïllat que analitza un GLB texturat d'un escaneig LiDAR (iPad) i n'identifica els elements
constructius (terra, parets, sostre, fals sostre, forjats, bigues, pilars) i d'instal·lacions
(conductes rectangulars, tubs rodons, corrugats). La sortida final serà un **inventari JSON**.
Els talls són material intermedi, no un lliurable: aquí no s'exporta DXF ni es dibuixen plànols.

No depèn de `main.js` ni de `appMode`. Només fa servir el Three.js del repo (`three/three.module.js`)
i una còpia de **three-mesh-bvh 0.9.18** (MIT) a `vendor/`, amb l'`import 'three'` reescrit a ruta
relativa perquè hi hagi una sola instància de Three i no calgui cap importmap ni pas de build.

## Estat

| Pas | Contingut | Estat |
|---|---|---|
| 1 | Marc de referència: vertical, alineació Manhattan, plans dominants (RANSAC), rols | ✅ |
| 2 | Motor de talls (BVH), polilínies amb tolerància, sèries amb pas i rang | ✅ |
| 3 | Identificació per seccions (cercle RANSAC, rectangle mínim, classificació) | ✅ |
| 4 | Continuïtat entre talls (eix, longitud) | pendent |
| 5 | Inventari JSON amb relacions | pendent |
| 6 | Pàgina de proves `extract-test.html` | pendent |

## Fitxers

| Fitxer | Què fa |
|---|---|
| `index.js` | API pública |
| `geometry.js` | "Sopa" de triangles en coordenades de món: des d'objectes THREE (`meshesToSoup`) o d'un GLB a Node (`readGLBSoup`, només geometria, aplica les transformacions dels nodes) |
| `frame.js` | Pas 1 |
| `slicer.js` | Pas 2 |
| `sections.js` | Pas 3: contorns candidats, context i classificació |
| `fit2d.js` | Ajust de cercle (RANSAC + Kåsa + Gauss-Newton) i rectangle d'àrea mínima (rotating calipers) |
| `levels.js` | Nivells locals (terra, sostre, fals sostre, suport) per a un punt, zona per zona |
| `cli.mjs` | Execució a Node sense navegador |
| `vendor/three-mesh-bvh.module.js` | Dependència copiada (amb la llicència al costat) |

## Ús

```js
import { meshesToSoup, prepareModel, sliceAt, sliceSeries, frameSummary } from './src/extract/index.js';

const soup = meshesToSoup(object3D);            // p. ex. cloud.userData.meshView de l'app
const { frame, slicer } = prepareModel(soup);   // pas 1 + BVH
frame.heights;                                  // { floor, falseCeiling, ceiling, clearHeight, ... }
frame.surfaces;                                 // terra, parets, fals sostre, forjat...
const tall = sliceAt(slicer, 'z', 1.25);        // tall vertical z = 1,25 m (marc alineat)
const serie = sliceSeries(slicer, 'y', { step: 0.05, range: [1.2, 2.8], weldTol: 0.005 });
const { sections, summary } = analyzeSections(frame, serie);   // pas 3
```

Des de la línia d'ordres:

```bash
node src/extract/cli.mjs escaneig.glb --out marc.json --step 0.05 --axes x,y,z --range-y 1.0,3.2
```

```bash
node tests/extract.test.mjs
```

## Pas 1 — Marc de referència

1. **Vertical.** Es fa la mitjana, ponderada per àrea, de les normals de les cares quasi horitzontals
   (±12°), amb el signe plegat cap a +Y. Es mesura la desviació respecte a +Y (convenció glTF).
   `vertical.gltfYConfirmed` és cert si la desviació és < 10°. La inclinació residual es corregeix.
2. **Alineació Manhattan.** Les normals de les cares quasi verticals es projecten al pla horitzontal i se'n
   fa la mitjana circular de 4θ. Això dona l'azimut dominant de les parets (mòdul 90°) i un
   `manhattanScore` (1 = totes les parets a 90°). El model es gira perquè les parets quedin
   ortogonals a X i Z. Es guarden `modelToAligned` i `alignedToModel` (Matrix4, ordre de columnes) per passar
   coordenades d'un marc a l'altre. **Totes les coordenades del mòdul són del marc alineat.**
3. **Plans: RANSAC per famílies.** Hi ha sis famílies d'orientació i sentit (+X, −X, +Y, −Y, +Z, −Z). Cada hipòtesi surt d'una
   mostra (un triangle triat ponderant per àrea; la seva coordenada fixa el pla). El consens és l'àrea d'inliers a
   ±`eps`, que es calcula amb sumes prefix. Es refina per mínims quadrats, permetent inclinació, i s'extreu el pla. S'atura quan
   el millor consens és < `minPlaneArea`. Les dues cares d'una placa prima (fals sostre) surten
   com a plans diferents.
4. **Components.** Cada pla RANSAC es parteix en components connexos de la seva petjada (graella de 35 cm, que salta
   forats d'una placa de fals sostre). Sense això, les cares inferiors de dos conductes a la mateixa cota formarien
   un sol pla "ample".
5. **Dominant o secundari.** Una component és dominant si té ≥ 3 m² i una petjada de ≥ 0,8 m d'amplada. Les cares de
   conductes, bigues i mobiliari surten com a **plans secundaris** i passen al pas 3.
6. **Rols.** Es basen en el sentit de la normal (la malla LiDAR orienta les cares cap a l'escàner) i en la massa
   de geometria **local**, per sobre i per sota, dins la petjada del pla (columnes de 0,5 m; s'ignora el que
   queda a menys de 15 cm):
   - `terra`: mira amunt i no té res a sota;
   - `sostre`: mira avall i no té res a sobre (s'anomena `forjat` si al model hi ha fals sostre);
   - `fals_sostre`: mira avall, té la sala a sota i té una **placa** (cara amunt a ≤ 25 cm per sobre) o plenum a sobre;
   - `fals_sostre` **inferit** (`inferred`): un "sostre" sense res escanejat a sobre, a la mateixa cota que un fals
     sostre confirmat, quan el model té un forjat ≥ 50 cm més amunt (el plenum no s'ha escanejat en aquella zona);
   - **franges**: components estretes que són la cara extrema (res a sobre si miren avall, res a sota si miren amunt)
     i són a ±20 cm d'un forjat ample (revoltons, ondulacions) o a ±8 cm d'un terra ample. Compten com a estructura;
   - `paret`: pla vertical dominant.
7. **Superfícies.** Els plans dominants amb el mateix rol, eix i sentit, a ≤ 10 cm i amb petjades properes,
   s'agrupen en una superfície (`S1`, `S2`…), perquè una mateixa superfície real surt fragmentada. Les cares de paret
   oposades amb 5–60 cm de separació i solapament en planta s'aparellen (`wallPair.thickness`).
8. **Unitats.** Es comprova l'alçada lliure terra-sostre: 1,8–12 → metres; 150–800 → cm; > 1.500 → mm.

## Pas 2 — Motor de talls

- La intersecció malla-pla es fa amb `MeshBVH.shapecast` (BVH `indirect`, de manera que l'índex de triangle del
  callback és el de la sopa). El punt de tall sobre una aresta es calcula sempre a partir del vèrtex de menor índex.
  Així, els dos triangles que comparteixen l'aresta donen exactament el mateix punt.
- **Unió.** Els extrems de segment a menys de `weldTol` (per defecte 5 mm) són el mateix node (graella de hash).
  Les cadenes es tallen als nodes de grau ≠ 2 (bifurcacions, malla no-manifold). Cada polilínia porta
  `closed`, `length`, punts 2D (u, v) i 3D, i el triangle d'origen de cada segment (`tris`).
  Per saber si un tram pertany a un pla dominant: `frame.triPlane[tri]`.
- **Coordenades del tall.** `y` (horitzontal): u = x, v = z. `x`: u = z, v = y. `z`: u = x, v = y.
- **Sèries.** `sliceSeries(slicer, axis, { step, range, weldTol })`. Els valors són múltiples del pas, de manera que són
  reproduïbles entre execucions i fitxers.

## Pas 3 — Identificació per seccions

Per a cada tall (`analyzeSections(frame, talls)`):

1. **Contorns candidats.** Es treuen els trams de polilínia que pertanyen a plans dominants (incloses les franges).
   Els trams restants que queden a < 3 cm s'agrupen en un contorn i es remostregen cada 1 cm.
2. **Filtres** (comptats a `summary.skipped`):
   - `relief`: tots els trams estan enganxats a l'estructura pels dos extrems i són poc profunds (≤ 20 cm i ≤ 0,35 de la corda). Són ondulacions del forjat, juntes o sòcols;
   - `thin`: costat curt < 3 cm;
   - `small` / `large`: < 2,5 cm o > 1,6 m;
   - `longitudinal`: allargat > 5:1. És un element tallat al llarg, i la família de talls perpendicular ja el recull;
   - `furniture`: en talls verticals, contorns a menys d'1,6 m del terra local;
   - `outsideBand`: en talls horitzontals, fora de la banda terra + 0,6 m … sostre − 0,4 m.
3. **Ajustos.**
   - Cercle: RANSAC de 3 punts amb inliers a max(1 cm, 8 % r). Es refina per mínims quadrats (Kåsa + 3 iteracions Gauss-Newton) i el radi no pot superar 0,6 × la mida del contorn.
   - Rectangle orientat d'àrea mínima: envolupant convexa + rotating calipers.
   - Per a tots dos es guarda el residu RMS, el residu **medià** i la cobertura (arc o costats).
4. **Qualitat.** Totes dues fan servir el residu medià, que és robust davant dels bonys de la malla i de les cantonades arrodonides. L'escala és relativa a la mida més el soroll absolut de la malla (4 mm), que pesa en els tubs petits:
   - cercle: `min(1, inliers/0,8) · min(1, cobertura/0,6) · exp(−mediana / (0,04·r + 4 mm))`;
   - rectangle: `min(1, costats/3) · exp(−mediana / (0,02·costat curt + 4 mm))`. Un costat que toca el sostre o el suport compta com a costat ocult.
   - La confiança és la millor qualitat, penalitzada si l'altra forma també encaixa (ambigüitat).
5. **Classificació** amb el context local (`levels.js`): la cara de sostre de sobre (`above`, `gapTop`) i el suport de sota (`below`, `gapBottom`):
   - cercle → `tub_rodo`. Si Ø ≤ 7,5 cm, marca `possibleCorrugat`: la malla LiDAR no distingeix l'ondulació;
   - rectangle penjat (no toca el sostre) → `conducte_rectangular`;
   - rectangle enganxat al forjat → `biga`, o `conducte_rectangular` si és ≥ 1,8 vegades més ample que alt. Les dues opcions queden a `alternatives` i la confiança es multiplica per 0,75;
   - talls horitzontals: rectangle ≥ 15 cm o cercle ≥ 20 cm → `pilar` (confiança × 0,6, fins a confirmar terra-sostre al pas 4);
   - un rectangle girat > 10° respecte als eixos afegeix `element_obliqu`;
   - qualitat < 0,4 → `dubtós`. En aquest cas, `confidence` és la confiança **que és dubtós** (1 − qualitat) i `reason` explica per què.

Cada secció porta `slice`, `center` (3D, marc alineat), `dims` (`diameter`, o `width` × `height`), `fits` (els dos ajustos complets), `context` i `alternatives`.

## Paràmetres (per defecte)

| Paràmetre | Valor | Notes |
|---|---|---|
| `eps` | 0,02 m | distància d'inlier dels plans; el soroll de la malla LiDAR mesurat és d'1 cm RMS |
| `angTolDeg` | 15° | tolerància angular de família |
| `minPlaneArea` | 0,25 m² | |
| `dominantMinArea` / `dominantMinWidth` | 3 m² / 0,8 m | |
| `groupTol` | 0,10 m | agrupació en superfícies |
| `sideGap` | 0,15 m | massa local per sobre/sota |
| `step` | 0,05 m | pas entre talls |
| `weldTol` | 0,005 m | arrodoneix les cantonades < 1 % del perímetre |
| `componentCell` | 0,35 m | connectivitat dels components d'un pla |
| `joinTol` (pas 3) | 0,03 m | trams que formen un mateix contorn |
| `minHeightAboveFloor` (pas 3) | 1,6 m | per sota, mobiliari |
| `contactTol` (pas 3) | 0,05 m | toca el sostre o el suport |
| `meshNoise` (pas 3) | 0,004 m | soroll absolut de la malla |
| `doubtfulBelow` (pas 3) | 0,4 | |

## Resultats amb el cas de prova (col·legi, 20 i 21/10/2026)

| | 20_10_2026.glb | 21_10_2026.glb |
|---|---|---|
| Triangles | 389.188 | 295.053 |
| Vertical Y | confirmada, 0,19° | confirmada, 0,34° |
| Gir de parets | −0,79° (Manhattan 0,67) | −0,26° (Manhattan 0,73) |
| Unitats | metres ✓ | metres ✓ |
| Terra | −1,872 | −1,501 i −1,694 (dos nivells, vegeu sota) |
| Fals sostre | 1,958 (14 m² en dos trossos; plaques retirades) | 1,180 (30 m², part inferit) |
| Forjat | 2,58 (revoltons: franges de 2,49 a 2,70) | 2,687 |
| Pas 1 | ~1 s | ~1 s |
| Talls a 5 cm, 3 eixos | 673 talls, ~2,4 s | 701 talls, ~2,4 s |
| Pas 3 | ~2,8 s | ~2,5 s |
| Seccions (pas 3) | 4.123: 663 tub rodó, 75 conducte, 1 biga, 3.384 dubtós | 3.139: 506 tub rodó, 100 conducte, 6 pilar, 2.527 dubtós |

Els dubtosos són sobretot contorns oberts i irregulars: conductes fusionats amb el forjat, aïllaments, encreuaments.
Una secció sola no els pot resoldre. El pas 4 els agrupa per continuïtat i n'extreu zones dubtoses amb coordenades.

**Dos nivells de terra al `21_10`.** No és deriva. El fals sostre és continu (1,17–1,23) mentre el terra fa un salt
d'uns 20 cm just a la paret de 20 cm de gruix de x ≈ 3,5. És una diferència de cota real entre dues sales. Dins de la sala
esquerra el terra varia uns 9 cm (petita deformació de l'escaneig): les distàncies verticals tenen una incertesa de ±5 cm.

Els GLB no porten transformacions als nodes (0 de 13 i 0 de 23). Per tant, el parser propi de l'app, que les ignora,
dona les mateixes coordenades que un lector glTF estàndard.

## Limitacions conegudes

- **Plans no ortogonals.** Les parets o els sostres que no són paral·lels a les direccions Manhattan no es detecten com a
  plans (el RANSAC és per famílies). Al pas 3 n'apareixeran els contorns com a "resta".
- **Forjats irregulars.** Un forjat ondulat o amb revoltons surt com a diverses bandes paral·leles. S'agrupen en una
  superfície amb `offsetRange`, però el nivell és una mitjana.
- **Diversos nivells de terra.** En el `21_10`, 19 cm de diferència entre zones. Pot ser un desnivell real o deriva de
  l'escaneig. El mòdul no ho pot distingir: ho informa a `heights.floorSpread`.
- **Alçada lliure.** `heights.clearHeight` es calcula amb la superfície principal de cada rol. Per a cada element,
  el context local (`levels.js`) dona el terra i el sostre de la seva zona.
- **Conductes paral·lels molt propers** (< ~0,35 m) a la mateixa cota: les cares inferiors poden formar un sol component
  "ample" i confondre's amb un fals sostre.
- **Conductes plans enganxats al forjat** (< 15 cm d'alt): la cara inferior pot passar per franja de forjat.
- **Corrugats**: només es poden marcar com a `possibleCorrugat` per diàmetre.
- **Secció individual**: la classificació biga/conducte i pilar/baixant és provisional fins al pas 4.
- **Sentit de les normals.** Si una malla no les té coherents, cal passar `signedFamilies: false`. Els rols llavors
  depenen només de la massa local.
