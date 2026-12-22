// Seuil tool: heights relative to the takeoff place, for pilots whose
// altitude reference is the ground they take off from.
//
// - Draw a polygon as with the polygon tool: click to add a vertex; right
//   click, or a click on the first vertex (for touch screens), closes it.
// - Then click the takeoff place, inside or outside the polygon. Its MNT
//   (RGE ALTI) is the reference altitude.
// - The MNS (MNS Correl) grid is then read over the polygon's bounding box
//   from the Géoplateforme WMS-R, tile by tile like the polygon tool (same
//   step, same margin around gaps, same parallelism). Every cell of the
//   polygon whose MNS is strictly above reference + threshold is shown in red
//   on the map, with its area and its share of the polygon.
// - The MNS of the current polygon stays in memory (seuilMns), so changing
//   the threshold reads no data again. A new takeoff place recomputes it.
//
// Grid, tiling and overlay helpers (polygonGrid, polygonTiles,
// fetchGridRetrying, buildThresholdOverlay, parsePolygonThreshold...) live in
// polygon.js; grid helpers (fetchGrid, fetchGridValue, unusableCells, the
// layers and constants) live in script.js.

const SEUIL_COLOR = '#65a30d'; // lime, --hue of .tool-lime in style.css
// Fill of the max marker: not the lime of the takeoff marker, nor the violet
// of the polygon tool's max marker, nor the red of the overlay.
const SEUIL_MAX_COLOR = '#0891b2'; // teal, --hue of .tool-teal in style.css

let seuilStep = 'draw';        // 'draw' the polygon, 'takeoff' place to click, 'done'
let seuilPoints = [];          // L.LatLng
let seuilLine = null;          // outline while drawing, then the closed polygon
let seuilPreview = null;
let seuilVertices = [];
let seuilTakeoff = null;       // { lat, lon, mnt } of the takeoff place; mnt in metres, null until read
let seuilTakeoffMarker = null;
let seuilMaxMarker = null;
let seuilRequest = null;       // AbortController of the request in flight
let seuilMns = null;           // { grid, mask, mns } of the closed polygon, for the threshold
let seuilStats = null;         // { step, usable, max, maxAt } of the closed polygon
let seuilLayer = null;         // red overlay of the cells above the threshold
let seuilTimer = null;         // pending rebuild of that overlay

function toggleSeuilMode() {
    seuilMode = !seuilMode;
    const btn = document.getElementById('seuilBtn');
    const mapEl = document.getElementById('map');
    if (seuilMode) {
        if (measureMode) toggleMeasureMode();
        if (headingMode) toggleHeadingMode();
        if (polygonMode) togglePolygonMode();
        btn.classList.add('btn-active');
        mapEl.classList.add('polygon-mode'); // crosshair cursor only
        map.doubleClickZoom.disable();
        map.on('mousemove', onSeuilMouseMove);
        log('🛫 Mode Seuil activé - Clic = sommet, clic droit ou premier sommet = fermer, puis cliquez le lieu de décollage', 'success');
    } else {
        btn.classList.remove('btn-active');
        mapEl.classList.remove('polygon-mode');
        map.doubleClickZoom.enable();
        map.off('mousemove', onSeuilMouseMove);
        clearSeuil();
        log('Mode Seuil désactivé', 'info');
    }
    updateModeHint();
}

// Left click on the map while the tool is active.
function seuilClick(latlng) {
    if (seuilStep === 'draw') {
        addSeuilPoint(latlng);
    } else if (seuilStep === 'takeoff') {
        setSeuilTakeoff(latlng);
    } else {
        // A click after the results starts a new polygon.
        clearSeuil();
        updateModeHint();
        addSeuilPoint(latlng);
    }
}

// Right click on the map while the tool is active: closes the polygon, or
// goes back to its drawing once it is closed (the only way out of the takeoff
// step, e.g. after "zone trop grande").
function seuilRightClick() {
    if (seuilStep === 'draw') {
        finishSeuilPolygon();
    } else if (seuilStep === 'takeoff') {
        clearSeuil();
        log('🛫 Polygone effacé - Dessinez un nouveau polygone', 'info');
        updateModeHint();
    }
}

function addSeuilPoint(latlng) {
    if (seuilPoints.length >= 3 && isNearMapPoint(seuilPoints[0], latlng)) {
        finishSeuilPolygon();
        return;
    }
    seuilPoints.push(latlng);
    redrawSeuilPolygon();
}

function redrawSeuilPolygon() {
    if (seuilLine) { map.removeLayer(seuilLine); seuilLine = null; }
    seuilVertices.forEach(m => map.removeLayer(m));
    seuilVertices = [];

    if (seuilStep !== 'draw') {
        seuilLine = L.polygon(seuilPoints, {
            color: SEUIL_COLOR, weight: 2, fillOpacity: 0.12, interactive: false
        }).addTo(map);
        return;
    }
    if (seuilPoints.length >= 2) {
        seuilLine = L.polyline(seuilPoints, { color: SEUIL_COLOR, weight: 2, interactive: false }).addTo(map);
    }
    seuilPoints.forEach((pt, i) => {
        // The first vertex is larger: tapping it closes the polygon.
        seuilVertices.push(L.circleMarker(pt, {
            radius: i === 0 ? 7 : 4, color: SEUIL_COLOR, weight: 2,
            fillColor: '#fff', fillOpacity: 1, interactive: false
        }).addTo(map));
    });
}

function onSeuilMouseMove(e) {
    if (seuilPreview) { map.removeLayer(seuilPreview); seuilPreview = null; }
    if (seuilStep !== 'draw' || seuilPoints.length === 0) return;
    const last = seuilPoints[seuilPoints.length - 1];
    const ring = seuilPoints.length >= 2 ? [last, e.latlng, seuilPoints[0]] : [last, e.latlng];
    seuilPreview = L.polyline(ring, {
        color: SEUIL_COLOR, weight: 2, dashArray: '6, 6', opacity: 0.7, interactive: false
    }).addTo(map);
}

function finishSeuilPolygon() {
    if (seuilStep !== 'draw') return;
    if (seuilPoints.length < 3) {
        log('⚠️ Il faut au moins 3 sommets pour fermer le polygone', 'info');
        return;
    }
    seuilStep = 'takeoff';
    if (seuilPreview) { map.removeLayer(seuilPreview); seuilPreview = null; }
    redrawSeuilPolygon();
    log('🛫 Polygone fermé - Cliquez le lieu de décollage (son MNT est l\'altitude de référence), clic droit = recommencer', 'info');
    updateModeHint();
}

// The takeoff place: its MNT is the reference altitude. Without MNT data the
// tool stays at the takeoff step so the user can click somewhere else.
function setSeuilTakeoff(latlng) {
    if (seuilRequest) seuilRequest.abort();
    releaseSeuilMns();
    removeSeuilTakeoffMarker();
    seuilTakeoff = { lat: latlng.lat, lon: latlng.lng, mnt: null };
    const coords = `${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`;
    log(`🛫 Lieu de décollage : ${coords} - lecture du MNT...`, 'info');

    const controller = new AbortController();
    seuilRequest = controller;
    const signal = controller.signal;
    fetchGridValue(MNT_LAYER, latlng.lat, latlng.lng, signal)
        .then(mnt => {
            if (signal.aborted) return;
            seuilRequest = null;
            if (mnt === null) {
                seuilTakeoff = null;
                const msg = 'Aucune donnée MNT au lieu de décollage. Cliquez un autre lieu.';
                log(`⚠️ ${msg}`, 'error');
                showSeuilMessage(msg, true);
                return;
            }
            seuilTakeoff.mnt = round1(mnt);
            showSeuilTakeoffMarker();
            log(`🛫 MNT au décollage : ${seuilTakeoff.mnt.toFixed(1)} m (altitude de référence)`, 'success');
            computeSeuil();
        })
        .catch(err => {
            if (signal.aborted) return;
            seuilRequest = null;
            seuilTakeoff = null;
            log(`Erreur seuil: ${err.message}`, 'error');
            showSeuilMessage(`Erreur : ${err.message}. Cliquez un autre lieu de décollage pour réessayer.`, true);
        });
}

function showSeuilTakeoffMarker() {
    removeSeuilTakeoffMarker();
    // The marker stays after the window is closed: a click on it brings the
    // results back, once computed. The click must not reach the map: seuil
    // mode stays active, so a bubbled click would set a new takeoff place.
    seuilTakeoffMarker = L.circleMarker([seuilTakeoff.lat, seuilTakeoff.lon], {
        radius: 7, color: '#fff', weight: 2, fillColor: SEUIL_COLOR, fillOpacity: 1,
        interactive: true, title: 'Lieu de décollage', bubblingMouseEvents: false
    }).on('click', e => {
        L.DomEvent.stop(e.originalEvent);
        if (seuilStep === 'done') showModal('seuilModal');
    }).addTo(map);
}

function removeSeuilTakeoffMarker() {
    if (seuilTakeoffMarker) { map.removeLayer(seuilTakeoffMarker); seuilTakeoffMarker = null; }
}

function removeSeuilMaxMarker() {
    if (seuilMaxMarker) { map.removeLayer(seuilMaxMarker); seuilMaxMarker = null; }
}

function clearSeuil() {
    if (seuilRequest) { seuilRequest.abort(); seuilRequest = null; }
    [seuilLine, seuilPreview, ...seuilVertices].forEach(layer => {
        if (layer) map.removeLayer(layer);
    });
    seuilLine = seuilPreview = null;
    seuilVertices = [];
    seuilPoints = [];
    seuilStep = 'draw';
    removeSeuilTakeoffMarker();
    removeSeuilMaxMarker();
    seuilTakeoff = null;
    releaseSeuilMns();
}

// Drops the MNS grid and the overlay: new polygon, new takeoff place, failed
// computation or nothing left.
function releaseSeuilMns() {
    clearTimeout(seuilTimer);
    seuilTimer = null;
    removeSeuilLayer();
    seuilMns = null;
    seuilStats = null;
}

function removeSeuilLayer() {
    if (seuilLayer) { map.removeLayer(seuilLayer); seuilLayer = null; }
}

// mns covers the tile plus NO_DATA_MARGIN cells on each side. seuilMns gets
// the mask and the MNS of every cell inside the polygon where the grid is
// usable, at index r * cols + c.
function accumulateSeuilTile(grid, tile, mns, out) {
    const m = NO_DATA_MARGIN;
    const w = tile.c1 - tile.c0 + 2 * m;
    const h = tile.r1 - tile.r0 + 2 * m;
    const bad = unusableCells(mns, w, h);
    for (const [r, lo, hi] of tile.spans) {
        const rowOffset = (r - tile.r0 + m) * w - tile.c0 + m;
        for (let c = lo; c < hi; c++) {
            const i = rowOffset + c;
            if (bad[i]) continue;
            out.mask[r * grid.cols + c] = 1;
            out.mns[r * grid.cols + c] = mns[i];
        }
    }
}

function computeSeuil() {
    const pts = seuilPoints.map(p => ({ lat: p.lat, lon: p.lng }));
    const grid = polygonGrid(pts);
    if (grid.step === null) {
        const boxKm2 = grid.cols * grid.rows * GRID_STEP * GRID_STEP / 1e6;
        const coarsest = POLY_STEPS[POLY_STEPS.length - 1];
        const maxKm2 = POLY_MAX_CELLS * coarsest * coarsest / 1e6;
        const msg = `Zone trop grande : emprise de ${boxKm2.toFixed(0)} km², maximum ${maxKm2.toFixed(0)} km².`;
        log(`⚠️ ${msg}`, 'error');
        showSeuilMessage(msg, true);
        return;
    }
    const tiles = polygonTiles(pts, grid);
    if (tiles.length === 0) {
        const msg = 'Polygone trop petit : aucune maille de 0,5 m à l\'intérieur.';
        log(`⚠️ ${msg}`, 'error');
        showSeuilMessage(msg, true);
        return;
    }

    const controller = new AbortController();
    seuilRequest = controller;
    const signal = controller.signal;
    const m = NO_DATA_MARGIN;
    const mb = tiles.reduce((s, t) => s + (t.r1 - t.r0 + 2 * m) * (t.c1 - t.c0 + 2 * m), 0) * 4 / 1e6;
    const stepStr = `${String(grid.step).replace('.', ',')} m`;
    const progress = done => `Calcul en cours au pas de ${stepStr} : ${done}/${tiles.length} tuile(s), ~${mb.toFixed(1)} Mo à télécharger...`;
    log(`🛫 ${progress(0)}`, 'info');
    showSeuilMessage(progress(0), false);

    const mns = { grid, mask: new Uint8Array(grid.cols * grid.rows), mns: new Float32Array(grid.cols * grid.rows) };
    seuilMns = mns;
    let next = 0, done = 0;
    const worker = () => {
        if (next >= tiles.length) return Promise.resolve();
        const tile = tiles[next++];
        const bbox = [
            grid.north - (tile.r1 + m) * grid.dLat, grid.west + (tile.c0 - m) * grid.dLon,
            grid.north - (tile.r0 - m) * grid.dLat, grid.west + (tile.c1 + m) * grid.dLon
        ];
        const w = tile.c1 - tile.c0 + 2 * m, h = tile.r1 - tile.r0 + 2 * m;
        return fetchGridRetrying(MNS_LAYER, bbox, w, h, signal).then(values => {
            if (signal.aborted) return;
            accumulateSeuilTile(grid, tile, values, mns);
            done++;
            if (tiles.length > 1) showSeuilMessage(progress(done), false, false);
            return worker();
        });
    };

    const workers = [];
    for (let k = 0; k < Math.min(POLY_PARALLEL, tiles.length); k++) workers.push(worker());
    Promise.all(workers)
        .then(() => {
            if (signal.aborted) return;
            seuilRequest = null;
            showSeuilStats(grid.step);
        })
        .catch(err => {
            if (signal.aborted) return;
            controller.abort(); // stop the other tiles
            seuilRequest = null;
            releaseSeuilMns(); // the grid is incomplete
            log(`Erreur seuil: ${err.message}`, 'error');
            showSeuilMessage(`Erreur : ${err.message}. Cliquez de nouveau le lieu de décollage pour réessayer.`, true);
        });
}

// The Seuil window with only a message (progress or error). With open set to
// false, the text is updated without reopening a window the user closed.
function showSeuilMessage(text, isError, open = true) {
    document.getElementById('seuilTakeoffLine').replaceChildren();
    document.getElementById('seuilStats').replaceChildren();
    const p = document.createElement('p');
    p.className = isError ? 'polygon-message polygon-error' : 'polygon-message';
    p.textContent = text;
    document.getElementById('seuilNotes').replaceChildren(p);
    document.getElementById('seuilThresholdRow').hidden = true;
    if (open) showModal('seuilModal');
}

function showSeuilStats(step) {
    const { grid, mask, mns } = seuilMns;
    let usable = 0, max = -Infinity, maxAt = null;
    for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue;
        usable++;
        if (mns[i] > max) {
            max = mns[i];
            const r = Math.floor(i / grid.cols), c = i % grid.cols;
            maxAt = {
                lat: grid.north - (r + 0.5) * grid.dLat,
                lon: grid.west + (c + 0.5) * grid.dLon
            };
        }
    }
    if (usable === 0) {
        releaseSeuilMns();
        const msg = 'Aucune donnée MNS dans ce polygone.';
        log(`⚠️ ${msg}`, 'error');
        showSeuilMessage(msg, true);
        return;
    }
    seuilStats = { step, usable, max, maxAt };
    seuilStep = 'done';
    updateModeHint();

    const ref = seuilTakeoff.mnt;
    const takeoff = document.getElementById('seuilTakeoffLine');
    takeoff.innerHTML = `<i class="fas fa-plane-up"></i> Lieu de décollage : ${seuilTakeoff.lat.toFixed(6)}, ${seuilTakeoff.lon.toFixed(6)} · MNT <b>${ref.toFixed(1)} m</b> (altitude de référence)`;

    const notes = [];
    if (step > GRID_STEP) {
        notes.push(`Grande zone : grille lue au pas de ${step} m au lieu de 0,5 m. Les objets fins (arbres isolés, poteaux) sont lissés, les maxima peuvent être sous-estimés.`);
    }
    notes.push(`Max au-dessus du décollage en ${maxAt.lat.toFixed(6)}, ${maxAt.lon.toFixed(6)} (point turquoise sur la carte, cliquer pour rouvrir ces résultats).`);
    notes.push('Zone rouge sur la carte : mailles où la surface (MNS) dépasse l\'altitude de référence plus le seuil ; les mailles sans donnée MNS ne sont jamais comptées.');
    notes.push('Altitudes NGF-IGN69.');
    document.getElementById('seuilNotes').innerHTML = notes.map(n => `<p>${n}</p>`).join('');

    removeSeuilMaxMarker();
    // Same as the takeoff marker: the click must not reach the map, where it
    // would start a new polygon.
    seuilMaxMarker = L.circleMarker([maxAt.lat, maxAt.lon], {
        radius: 6, color: '#fff', weight: 2, fillColor: SEUIL_MAX_COLOR, fillOpacity: 1,
        interactive: true, title: 'Max au-dessus du décollage', bubblingMouseEvents: false
    }).on('click', e => {
        L.DomEvent.stop(e.originalEvent);
        if (seuilStep === 'done') showModal('seuilModal');
    }).addTo(map);

    document.getElementById('seuilThresholdRow').hidden = false;
    showModal('seuilModal');
    applySeuilThreshold(document.getElementById('seuilThreshold').value);
}

// Threshold typed in the window, in metres; the overlay is rebuilt once the
// typing pauses, not for every character.
function setSeuilThreshold(value) {
    clearTimeout(seuilTimer);
    seuilTimer = setTimeout(() => applySeuilThreshold(value), POLY_THRESHOLD_DELAY);
}

// The cells of the polygon whose MNS is strictly above reference + threshold
// are shown in red on the map, and the window gives their area and their
// share of the polygon (of the cells with a usable MNS). The MNS comes from
// seuilMns, so a new threshold reads no data again. The overlay is
// independent of the window: it stays on the map when the window is closed,
// and goes with the polygon when it is cleared.
function applySeuilThreshold(value) {
    seuilTimer = null;
    if (!seuilMns || !seuilTakeoff || seuilTakeoff.mnt === null) return;
    const result = document.getElementById('seuilThresholdResult');
    const threshold = parsePolygonThreshold(value);
    if (threshold === null) {
        removeSeuilLayer();
        result.textContent = 'Seuil non valide : aucune zone affichée.';
        renderSeuilStats('—', '—');
        return;
    }

    const { grid, mask, mns } = seuilMns;
    const ref = seuilTakeoff.mnt;
    const limit = ref + threshold;
    const { layer, count, total } = buildThresholdOverlay(grid, mask, mns, limit);
    removeSeuilLayer();
    if (layer) seuilLayer = layer.addTo(map);

    const { step, max } = seuilStats;
    const areaStr = polygonAreaStr(count * step * step);
    const pct = (count / total * 100).toLocaleString('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    renderSeuilStats(areaStr, `${pct} %`);
    result.innerHTML = `Zone rouge : MNS > <b>${limit.toFixed(1)} m</b> (${ref.toFixed(1)} + ${threshold})`;
    log(`🛫 Seuil ${String(threshold).replace('.', ',')} m : ${areaStr} (${pct} %) au-dessus de ${limit.toFixed(1)} m`, 'info');
}

// Stats of the window. The reference and the max do not depend on the
// threshold; the area and the share do ('—' when the threshold is invalid).
function renderSeuilStats(areaStr, partStr) {
    const ref = seuilTakeoff.mnt;
    const stat = (label, value) => `<div class="stat"><span>${label}</span><b>${value}</b></div>`;
    document.getElementById('seuilStats').innerHTML =
        stat('Altitude de référence (MNT au décollage)', `${ref.toFixed(1)} m`) +
        stat('Surface au-dessus du seuil', areaStr) +
        stat('Part du polygone', partStr) +
        stat('Max au-dessus du décollage', `${(seuilStats.max - ref).toFixed(1)} m`);
}
