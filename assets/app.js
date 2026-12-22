(function () {
  "use strict";

  const DATA = window.RENT_ATLAS_DATA;
  if (!DATA) return;

  const { meta, cities, districts, lines, stations, intercity, reports, airports } = DATA;
  const $ = (id) => document.getElementById(id);
  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

  const dom = {
    map: $("map"),
    detail: $("detail"),
    legend: $("legend"),
    legendBar: $("legendBar"),
    layers: $("layersPanel"),
    openLayers: $("openLayers"),
    openNotes: $("openNotes"),
    dialog: $("notesDialog"),
    search: $("searchInput"),
    searchClear: $("searchClear"),
    searchResults: $("searchResults"),
    toggleRent: $("toggleRent"),
    toggleMetro: $("toggleMetro"),
    toggleIntercity: $("toggleIntercity"),
    toggleStations: $("toggleStations"),
    toggleAirports: $("toggleAirports"),
    linePanel: $("linePanel"),
    lineKicker: $("lineKicker"),
    lineTabs: $("lineTabs"),
    linePanelBody: $("linePanelBody"),
    linePanelClose: $("linePanelClose"),
  };

  const FOCUS_ZOOM = 10.25;
  let selectedDistrictLayer = null;
  let selectedStationMarker = null;
  let searchList = [];
  let searchActive = -1;
  let lockedCityKey = null;
  let cityLockGraceUntil = 0;
  let selectedLine = null;
  let lineContextFids = null;
  let linePanelCityKey = null;
  let lineMode = "metro";
  let lineSort = "default";
  let stopSort = "order";
  let linePanelSuppressed = false;
  let lineStopMarkers = [];
  let selectedLineStopMarker = null;
  const lineStopsLayer = L.layerGroup();

  // ---------- static UI values ----------

  $("rentCount").textContent = `${meta.coverage.districtsWithRent} 个区县/镇街`;
  $("metroCount").textContent = `${meta.coverage.metroLines} 段 · 放大`;
  $("intercityCount").textContent = `${meta.coverage.intercityLines} 条`;
  $("airportCount").textContent = `${meta.coverage.airports} 座`;
  document.documentElement.style.setProperty("--missing", meta.missingColor);
  const rentScale = meta.rentScale;
  dom.legendBar.style.background = `linear-gradient(to right, ${rentScale.stops.join(", ")})`;
  $("legendTicks").innerHTML = rentScale.ticks
    .map((tick) => `<span style="left:${tick.position}%">${esc(tick.label)}</span>`)
    .join("");

  // ---------- map ----------

  const map = L.map("map", {
    zoomControl: false,
    attributionControl: false,
    minZoom: 6.5,
    maxZoom: 14,
    zoomSnap: 0.25,
    zoomDelta: 0.5,
    wheelPxPerZoomLevel: 110,
    maxBounds: [
      [21.2, 111.0],
      [25.4, 115.7],
    ],
    maxBoundsViscosity: 1.0,
  });

  map.setView([22.72, 113.5], 8, { animate: false });
  L.tileLayer("https://tile.openstreetmap.de/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(map);
  L.control.zoom({ position: "bottomright" }).addTo(map);

  [
    ["intercityPane", 405],
    ["maskPane", 210],
    ["metroPane", 410],
    ["stationsPane", 420],
    ["labelsPane", 440],
    ["badgesPane", 450],
    ["stopLabelsPane", 460],
  ].forEach(([name, zIndex]) => {
    map.createPane(name);
    map.getPane(name).style.zIndex = String(zIndex);
  });

  const airportLayer = L.layerGroup();
  const airportIcon = L.divIcon({
    className: "airport-marker",
    html: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5L21 16z"/></svg>',
    iconSize: [18, 18],
    iconAnchor: [9, 9],
    tooltipAnchor: [0, -10],
  });
  airports.forEach((airport) => {
    const marker = L.marker([airport.lat, airport.lng], {
      icon: airportIcon,
      title: airport.name,
      riseOnHover: true,
      keyboard: true,
    });
    marker.bindTooltip(
      `<span class="tip-title">${esc(airport.name)}</span><span class="tip-value">${esc(airport.iata)} · ${esc(airport.city)}</span>`,
      { direction: "top", offset: [0, -8], className: "map-tip", opacity: 1 }
    );
    marker.addTo(airportLayer);
  });
  if (dom.toggleAirports.checked) airportLayer.addTo(map);

  // ---------- cities + labels ----------

  const cityBackdrop = L.geoJSON(cities, {
    pane: "overlayPane",
    interactive: false,
    style: {
      color: "#345e70",
      weight: 1.1,
      opacity: 0.5,
      fill: false,
      lineJoin: "round",
    },
  }).addTo(map);
  const prdBounds = cityBackdrop.getBounds();
  map.setMaxBounds(prdBounds.pad(0.015));
  // The map view is clamped to the Greater Bay Area; this mask keeps Taiwan
  // and its immediate waters off the basemap if a very wide viewport leaks past.
  L.rectangle([[20.8, 118.6], [26, 122.8]], {
    pane: "maskPane",
    interactive: false,
    stroke: false,
    fillColor: "#E9EEF0",
    fillOpacity: 1,
  }).addTo(map);

  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function pointInPolygonCoords(x, y, rings) {
    if (!pointInRing(x, y, rings[0])) return false;
    return !rings.slice(1).some((ring) => pointInRing(x, y, ring));
  }

  function pointInGeometry(x, y, geometry) {
    if (geometry.type === "Polygon") return pointInPolygonCoords(x, y, geometry.coordinates);
    if (geometry.type === "MultiPolygon") {
      return geometry.coordinates.some((polygon) => pointInPolygonCoords(x, y, polygon));
    }
    return false;
  }

  function inferredCityFeature() {
    const center = map.getCenter();
    const containing = cities.features.find((feature) => pointInGeometry(center.lng, center.lat, feature.geometry));
    if (containing) return containing;
    // If the map center is just offshore, fall back to the nearest city centre.
    return cities.features.reduce((best, feature) => {
      const p = feature.properties;
      const distance = (p.center[0] - center.lng) ** 2 + (p.center[1] - center.lat) ** 2;
      return !best || distance < best.distance ? { feature, distance } : best;
    }, null).feature;
  }

  function activeCityFeature() {
    const zoom = map.getZoom();
    const center = map.getCenter();
    if (lockedCityKey) {
      const locked = cities.features.find((feature) => feature.properties.key === lockedCityKey);
      if (locked) {
        const centerInside = pointInGeometry(center.lng, center.lat, locked.geometry);
        const centerInBounds = L.latLngBounds(locked.properties.bounds).contains(center);
        if (centerInside || centerInBounds || Date.now() < cityLockGraceUntil) return locked;
      }
      lockedCityKey = null;
    }
    if (zoom < FOCUS_ZOOM) return null;
    return inferredCityFeature();
  }

  function metroServesCity(line, short) {
    return line.city === short || (line.alsoCities || []).includes(short);
  }

  function activeMetroRecords() {
    if (!dom.toggleMetro.checked) return [];
    if (selectedLine) {
      if (selectedLine.kind !== "metro") return [];
      return metroRecords.filter((record) => record.line === selectedLine.line);
    }
    const active = activeCityFeature();
    if (!active) return metroRecords;
    const short = active.properties.short;
    return metroRecords.filter((record) => metroServesCity(record.line, short));
  }

  const cityLabelLayer = L.layerGroup();
  cities.features.forEach((feature) => {
    const p = feature.properties;
    const icon = L.divIcon({
      className: "city-label-wrap",
      html: `<span class="city-label">${esc(p.short)}</span>`,
      iconSize: [58, 24],
      iconAnchor: [29, 12],
    });
    const marker = L.marker([p.center[1], p.center[0]], {
      icon,
      pane: "labelsPane",
      keyboard: false,
      riseOnHover: true,
      zIndexOffset: 700,
    });
    marker.on("click", () => focusCity(p.key));
    marker.addTo(cityLabelLayer);
  });

  // ---------- rent polygons (districts + towns) ----------

  function districtStyle(feature) {
    const rent = feature.properties.rent;
    const style = {
      color: "#ffffff",
      weight: 1.15,
      opacity: 1,
      fillColor: rent === null ? meta.missingColor : feature.properties.rentColor || meta.missingColor,
      fillOpacity: rent === null ? 0.5 : 0.94,
      lineJoin: "round",
    };
    if (feature.properties.estimated) style.dashArray = "3 3";
    return style;
  }

  function baseDistrictStyle(feature) {
    const style = districtStyle(feature);
    const p = feature.properties;
    if (selectedLine && lineContextFids) {
      if (!lineContextFids.has(p.fid)) {
        style.fillOpacity = 0.06;
        style.opacity = 0.16;
        style.color = "#d6e7ed";
        style.weight = 0.6;
      }
    } else {
      const active = activeCityFeature();
      if (active && p.cityKey !== active.properties.key) {
        style.fillOpacity = feature.properties.rent === null ? 0.1 : 0.2;
        style.opacity = 0.38;
        style.color = "#e0edf2";
        style.weight = 0.8;
      }
    }
    return style;
  }

  function selectedDistrictStyle(feature) {
    return Object.assign(districtStyle(feature), {
      color: "#0a2e3d",
      weight: 2.5,
      fillOpacity: 1,
    });
  }

  function districtTooltip(p) {
    if (p.rent === null) {
      return `<span class="tip-title">${esc(p.name)}</span><span class="tip-value tip-muted">原报告未列出</span>`;
    }
    return `<span class="tip-title">${esc(p.name)}</span><span class="tip-value">${p.estimated ? "≈ " : ""}¥${p.rent.toFixed(2)} ${esc(meta.unit)}${p.estimated ? " · 估算" : ""}</span>`;
  }

  const districtLayer = L.geoJSON(districts, {
    pane: "overlayPane",
    style: baseDistrictStyle,
    onEachFeature: (feature, layer) => {
      const p = feature.properties;
      layer.bindTooltip(districtTooltip(p), {
        sticky: true,
        direction: "top",
        className: "map-tip",
        opacity: 1,
      });
      layer.on("mouseover", () => {
        if (selectedDistrictLayer === layer) return;
        layer.setStyle({
          weight: 1.9,
          color: "#173f52",
          fillOpacity: p.rent === null ? 0.66 : 1,
        });
      });
      layer.on("mouseout", () => {
        if (selectedDistrictLayer !== layer) layer.setStyle(baseDistrictStyle(feature));
      });
      layer.on("click", () => selectDistrict(feature, layer));
    },
  }).addTo(map);

  const districtLayerByFid = new Map();

  function decorateDistrict(layer) {
    const el = layer.getElement();
    if (!el) return;
    const p = layer.feature.properties;
    el.setAttribute("data-district", p.name);
    el.setAttribute("data-city-key", p.cityKey);
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute(
      "aria-label",
      p.rent === null
        ? `${p.name}，原报告未列出`
        : `${p.name}，${p.estimated ? "估算" : ""}${p.rent.toFixed(2)} 元每平方米每月`
    );
    if (el.dataset.rentKbBound) return;
    el.dataset.rentKbBound = "1";
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectDistrict(layer.feature, layer);
      }
    });
  }

  districtLayer.eachLayer((layer) => {
    districtLayerByFid.set(layer.feature.properties.fid, layer);
    layer.on("add", () => decorateDistrict(layer));
    decorateDistrict(layer);
  });

  const districtLabelLayer = L.layerGroup();
  const districtLabelMarkers = [];
  districts.features.forEach((feature) => {
    const p = feature.properties;
    if (!p.center) return;
    const icon = L.divIcon({
      className: "district-label-wrap",
      html: `<span class="district-label ${p.rent === null ? "is-unlisted" : ""}">${esc(p.name)}</span>`,
      iconSize: [0, 0],
    });
    const marker = L.marker([p.center[1], p.center[0]], {
      icon,
      pane: "labelsPane",
      interactive: false,
      keyboard: false,
    });
    marker._cityKey = p.cityKey;
    marker._fid = p.fid;
    marker.addTo(districtLabelLayer);
    districtLabelMarkers.push(marker);
  });

  // ---------- metro lines ----------

  const metroCasingLayer = L.layerGroup();
  const metroColorLayer = L.layerGroup();
  const metroRecords = [];
  const lineColorByName = new Map();

  lines.forEach((line) => {
    const latlngs = line.coords.map(([lng, lat]) => [lat, lng]);
    if (latlngs.length < 2) return;
    lineColorByName.set(line.name, line.color);
    const casing = L.polyline(latlngs, {
      pane: "metroPane",
      color: "#ffffff",
      weight: 4.3,
      opacity: 0.96,
      lineCap: "round",
      lineJoin: "round",
      interactive: false,
    });
    const colorLayer = L.polyline(latlngs, {
      pane: "metroPane",
      color: line.color,
      weight: 1.9,
      opacity: 1,
      lineCap: "round",
      lineJoin: "round",
      interactive: true,
      bubblingMouseEvents: false,
    });
    colorLayer.bindTooltip(`<span class="tip-title">${esc(line.name)}</span>`, {
      sticky: true,
      direction: "top",
      className: "map-tip",
      opacity: 1,
    });
    casing.addTo(metroCasingLayer);
    colorLayer.addTo(metroColorLayer);
    metroRecords.push({ line, casing, colorLayer });
  });
  function readableOn(hex) {
    const raw = String(hex).replace("#", "");
    if (!/^[0-9a-fA-F]{6}$/.test(raw)) return "#ffffff";
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.61 ? "#102f3e" : "#ffffff";
  }

  const badgeLayer = L.layerGroup();

  function updateBadges() {
    badgeLayer.clearLayers();
    if (!dom.toggleMetro.checked) {
      if (map.hasLayer(badgeLayer)) map.removeLayer(badgeLayer);
      return;
    }
    const active = activeCityFeature();
    if (!active && !selectedLine) {
      if (map.hasLayer(badgeLayer)) map.removeLayer(badgeLayer);
      return;
    }
    const activeRecords = activeMetroRecords();
    if (!activeRecords.length) {
      if (map.hasLayer(badgeLayer)) map.removeLayer(badgeLayer);
      return;
    }
    const view = map.getBounds().pad(0.04);
    const placed = [];
    activeRecords.forEach(({ line, colorLayer }) => {
      if (!view.intersects(colorLayer.getBounds())) return;
      const latlngs = colorLayer.getLatLngs();
      if (latlngs.length < 2) return;
      const fractions = [0.5, 0.33, 0.67, 0.2, 0.8, 0.1, 0.9];
      let chosen = null;
      for (const fraction of fractions) {
        const latlng = latlngs[Math.round((latlngs.length - 1) * fraction)];
        if (!view.contains(latlng)) continue;
        const point = map.latLngToContainerPoint(latlng);
        if (placed.some((other) => other.distanceTo(point) < 26)) continue;
        placed.push(point);
        chosen = latlng;
        break;
      }
      if (!chosen) return;
      const badge = L.divIcon({
        className: "line-badge-wrap",
        html: `<span class="line-badge" style="background:${line.color};color:${readableOn(line.color)}">${esc(line.badge || "·")}</span>`,
        iconSize: [0, 0],
      });
      L.marker(chosen, { icon: badge, pane: "badgesPane", interactive: false, keyboard: false }).addTo(badgeLayer);
    });
    if (badgeLayer.getLayers().length) {
      if (!map.hasLayer(badgeLayer)) badgeLayer.addTo(map);
    } else if (map.hasLayer(badgeLayer)) {
      map.removeLayer(badgeLayer);
    }
  }

  // ---------- intercity rail ----------

  const intercityCasingLayer = L.layerGroup();
  const intercityColorLayer = L.layerGroup();
  const intercityPolylines = [];

  (intercity || []).forEach((rail) => {
    (rail.paths || []).forEach((coords) => {
      const latlngs = coords.map(([lng, lat]) => [lat, lng]);
      if (latlngs.length < 2) return;
      const casing = L.polyline(latlngs, {
        pane: "intercityPane",
        color: "#ffffff",
        weight: 4.4,
        opacity: 0.76,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      });
      const line = L.polyline(latlngs, {
        pane: "intercityPane",
        color: "#2c596d",
        weight: 1.75,
        opacity: 0.9,
        dashArray: "5 5",
        lineCap: "butt",
        lineJoin: "round",
        interactive: true,
        bubblingMouseEvents: false,
      });
      line.bindTooltip(`<span class="tip-title">${esc(rail.name)}</span><span class="tip-value tip-muted">城际铁路</span>`, {
        sticky: true,
        direction: "top",
        className: "map-tip",
        opacity: 1,
      });
      casing.addTo(intercityCasingLayer);
      line.addTo(intercityColorLayer);
      intercityPolylines.push({ rail, casing, line });
    });
  });

  function syncMetro() {
    metroCasingLayer.clearLayers();
    metroColorLayer.clearLayers();
    const activeRecords = activeMetroRecords();
    if (!activeRecords.length) {
      if (map.hasLayer(metroColorLayer)) map.removeLayer(metroColorLayer);
      if (map.hasLayer(metroCasingLayer)) map.removeLayer(metroCasingLayer);
      return;
    }
    activeRecords.forEach(({ casing, colorLayer }) => {
      casing.addTo(metroCasingLayer);
      colorLayer.addTo(metroColorLayer);
    });
    if (!map.hasLayer(metroCasingLayer)) metroCasingLayer.addTo(map);
    if (!map.hasLayer(metroColorLayer)) metroColorLayer.addTo(map);
  }

  function syncIntercity() {
    intercityCasingLayer.clearLayers();
    intercityColorLayer.clearLayers();
    let visibleLines = [];
    if (dom.toggleIntercity.checked) {
      if (selectedLine) {
        if (selectedLine.kind === "rail") visibleLines = [selectedLine.line];
      } else {
        const active = activeCityFeature();
        visibleLines = active
          ? intercity.filter((rail) => (rail.cities || []).includes(active.properties.key))
          : intercity;
      }
    }
    if (!visibleLines.length) {
      if (map.hasLayer(intercityColorLayer)) map.removeLayer(intercityColorLayer);
      if (map.hasLayer(intercityCasingLayer)) map.removeLayer(intercityCasingLayer);
      return;
    }
    intercityPolylines.forEach(({ rail, casing, line }) => {
      if (!visibleLines.includes(rail)) return;
      casing.addTo(intercityCasingLayer);
      line.addTo(intercityColorLayer);
    });
    if (!map.hasLayer(intercityCasingLayer)) intercityCasingLayer.addTo(map);
    if (!map.hasLayer(intercityColorLayer)) intercityColorLayer.addTo(map);
  }

  // ---------- metro stations ----------

  const stationLayer = L.layerGroup();
  const stationMarkers = [];
  const stationMarkerByStation = new Map();

  function stationRadius() {
    const zoom = map.getZoom();
    if (zoom < 10.5) return 2.6;
    if (zoom < 11.5) return 3.2;
    return 3.9;
  }

  function applyStationStyle(marker, selected) {
    const radius = stationRadius();
    marker.setStyle({
      radius: selected ? radius + 1.8 : radius,
      color: selected ? "#102f3e" : "#ffffff",
      weight: selected ? 1.8 : 1.1,
      opacity: 1,
      fillColor: selected ? "#0d5065" : "#174257",
      fillOpacity: selected ? 1 : 0.92,
    });
  }

  stations.forEach((station) => {
    const marker = L.circleMarker([station.lat, station.lng], {
      pane: "stationsPane",
      radius: 2.6,
      bubblingMouseEvents: false,
      interactive: true,
      keyboard: true,
      color: "#ffffff",
      weight: 1.1,
      opacity: 1,
      fillColor: "#174257",
      fillOpacity: 0.92,
    });
    marker._station = station;
    marker.bindTooltip(
      `<span class="tip-title">${esc(station.name)}</span><span class="tip-value tip-muted">${esc(station.city)} · ${station.lines.length} 条线路</span>`,
      { direction: "top", offset: [0, -4], className: "map-tip", opacity: 1 }
    );
    marker.on("mouseover", () => {
      if (selectedStationMarker !== marker) marker.setStyle({ radius: stationRadius() + 1.5, fillColor: "#126b82" });
    });
    marker.on("mouseout", () => applyStationStyle(marker, selectedStationMarker === marker));
    marker.on("click", () => selectStation(station, marker));
    marker.on("add", () => {
      const el = marker.getElement();
      if (el) el.setAttribute("data-station", station.name);
    });
    marker.addTo(stationLayer);
    stationMarkers.push(marker);
    stationMarkerByStation.set(station, marker);
  });

  // Only show major junctions at city zoom; all stations after zooming closer.
  function syncStations() {
    const zoom = map.getZoom();
    const activeCity = selectedLine ? null : activeCityFeature();
    if (selectedLine || !dom.toggleStations.checked || zoom < 10.5 || !activeCity) {
      if (map.hasLayer(stationLayer)) map.removeLayer(stationLayer);
      return;
    }
    stationLayer.clearLayers();
    const showAll = zoom >= 11.25;
    const short = activeCity.properties.short;
    stationMarkers.forEach((marker) => {
      if (marker._station.city !== short) return;
      if (showAll || marker._station.lines.length > 1) stationLayer.addLayer(marker);
    });
    if (!map.hasLayer(stationLayer)) stationLayer.addTo(map);
    stationMarkers.forEach((marker) => applyStationStyle(marker, marker === selectedStationMarker));
  }

  // ---------- selected line: stops, rent reference and line chooser ----------

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function lineStopRows(kind, line) {
    return (line.stops || []).map((stop) => {
      if (kind === "metro") {
        const station = stations[stop.stationId];
        return {
          name: stop.name,
          rent: station ? station.rent : null,
          estimated: Boolean(station && station.rentEstimated),
          districtName: station ? station.districtName : "",
          transfer: Boolean(station && (station.lines.length > 1 || (station.intercityLines || []).length > 0)),
          station,
          stop,
        };
      }
      const otherRail = intercity.some(
        (rail) =>
          rail !== line &&
          (rail.stops || []).some((s) => s.name === stop.name && s.cityKey === stop.cityKey)
      );
      return {
        name: stop.name,
        rent: stop.rent,
        estimated: Boolean(stop.rentEstimated),
        districtName: stop.districtName || stop.city,
        transfer: Boolean(stop.metroStationId != null || otherRail),
        station: stop.metroStationId != null ? stations[stop.metroStationId] : null,
        stop,
      };
    });
  }

  function lineContextFor(kind, line) {
    const fids = new Set();
    lineStopRows(kind, line).forEach((row) => {
      const fid =
        kind === "metro"
          ? row.station && row.station.districtFid
          : row.stop && row.stop.districtFid;
      if (fid) fids.add(fid);
    });
    return fids.size ? fids : null;
  }

  function getLineLists(cityKey) {
    const feature = cities.features.find((item) => item.properties.key === cityKey);
    if (!feature) return null;
    const short = feature.properties.short;
    return {
      key: cityKey,
      short,
      feature,
      metro: lines.filter((line) => metroServesCity(line, short)),
      rail: intercity.filter((rail) => (rail.cities || []).includes(cityKey)),
    };
  }

  function lineSymbol(kind, line) {
    if (kind === "metro") {
      return `<span class="line-symbol" style="background:${line.color};color:${readableOn(line.color)}">${esc(line.badge || "·")}</span>`;
    }
    return '<span class="line-symbol rail">城际</span>';
  }

  const lineAverageRentCache = new WeakMap();
  function lineAverageRent(kind, line) {
    if (lineAverageRentCache.has(line)) return lineAverageRentCache.get(line);
    const rents = lineStopRows(kind, line)
      .map((row) => row.rent)
      .filter((value) => typeof value === "number");
    const average = rents.length ? rents.reduce((sum, value) => sum + value, 0) / rents.length : null;
    lineAverageRentCache.set(line, average);
    return average;
  }

  function renderLinePanelList() {
    const lists = getLineLists(linePanelCityKey);
    if (!lists) {
      dom.linePanel.hidden = true;
      return;
    }
    if (lineMode === "metro" && !lists.metro.length && lists.rail.length) lineMode = "rail";
    if (lineMode === "rail" && !lists.rail.length && lists.metro.length) lineMode = "metro";
    if (lineMode === "rail" && lineSort === "ridership") lineSort = "default";
    dom.lineKicker.textContent = `${lists.short} · 选择线路`;
    dom.lineTabs.hidden = false;
    $("metroTabCount").textContent = String(lists.metro.length);
    $("railTabCount").textContent = String(lists.rail.length);
    dom.lineTabs.querySelectorAll(".line-tab").forEach((tab) => {
      const selected = tab.dataset.lineTab === lineMode;
      tab.classList.toggle("is-active", selected);
      tab.setAttribute("aria-selected", String(selected));
    });
    const activeList = lineMode === "metro" ? lists.metro : lists.rail;
    if (!activeList.length) {
      dom.linePanelBody.innerHTML = `<p class="line-panel-empty">该市暂无${lineMode === "metro" ? "地铁" : "城际"}线路数据。</p>`;
      return;
    }
    const sortButton = (key, label, title) =>
      `<button class="sort-button${lineSort === key ? " is-active" : ""}" type="button" data-line-sort="${key}" aria-pressed="${lineSort === key}"${title ? ` title="${title}"` : ""}>${label}</button>`;
    const sortControl = `
      <div class="line-sort" role="group" aria-label="线路排序">
        <span>排序</span>
        ${sortButton("default", "默认")}
        ${lineMode === "metro" ? sortButton("ridership", "客流", "按2025年日均客运量排序") : ""}
        ${sortButton("rent", "平均租金", "按站点参考租金平均值排序")}
      </div>`;
    const entries = activeList.map((line, index) => ({
      line,
      index,
      averageRent: lineAverageRent(lineMode, line),
      ridership: lineMode === "metro" ? line.ridershipDailyWan : null,
    }));
    if (lineSort === "ridership") {
      entries.sort((a, b) => (b.ridership ?? -Infinity) - (a.ridership ?? -Infinity) || a.index - b.index);
    } else if (lineSort === "rent") {
      entries.sort((a, b) => (b.averageRent ?? -Infinity) - (a.averageRent ?? -Infinity) || a.index - b.index);
    }
    dom.linePanelBody.innerHTML = `${sortControl}<div class="line-list">${entries
      .map(({ line, index, averageRent, ridership }) => {
        const meta =
          lineSort === "ridership"
            ? ridership == null
              ? "暂无客流"
              : `${ridership.toFixed(1)} 万/日`
            : lineSort === "rent"
              ? averageRent == null
                ? "—"
                : `¥${averageRent.toFixed(1)}`
              : `${line.stops.length} 站`;
        return `
          <button class="line-option" type="button" data-kind="${lineMode}" data-index="${index}">
            ${lineSymbol(lineMode, line)}
            <span class="line-option-name">${esc(line.name)}</span>
            <span class="line-option-meta">${meta}</span>
          </button>`;
      })
      .join("")}</div>`;
    dom.linePanelBody.scrollTop = 0;
  }

  function renderLineDetail() {
    if (!selectedLine) return;
    const { kind, line } = selectedLine;
    const rows = lineStopRows(kind, line);
    const rents = rows.map((row) => row.rent).filter((value) => typeof value === "number");
    const rentMedian = median(rents);
    const transferCount = rows.filter((row) => row.transfer).length;
    const estimatedCount = rows.filter((row) => row.estimated).length;
    const ridership = kind === "metro" ? line.ridershipDailyWan : null;
    const lists = getLineLists(linePanelCityKey);
    dom.lineKicker.textContent = `${lists ? lists.short + " · " : ""}${kind === "metro" ? "地铁" : "城际"}`;
    dom.lineTabs.hidden = true;
    const stopSortButton = (key, label) =>
      `<button class="sort-button${stopSort === key ? " is-active" : ""}" type="button" data-stop-sort="${key}" aria-pressed="${stopSort === key}">${label}</button>`;
    const stopSortControl = rows.length
      ? `<div class="line-sort stop-sort" role="group" aria-label="站点排序">
          <span>站点排序</span>
          ${stopSortButton("order", "沿线顺序")}
          ${stopSortButton("rent", "租金从高到低")}
        </div>`
      : "";
    const indexedRows = rows.map((row, originalIndex) => ({ ...row, originalIndex }));
    const displayRows =
      stopSort === "rent"
        ? indexedRows.slice().sort((a, b) => (b.rent ?? -Infinity) - (a.rent ?? -Infinity) || a.originalIndex - b.originalIndex)
        : indexedRows;
    const stopHtml = displayRows.length
      ? displayRows
          .map(
            (row, displayIndex) => `
              <button class="stop-row" type="button" data-stop-index="${row.originalIndex}">
                <span class="stop-index">${String(stopSort === "rent" ? displayIndex + 1 : row.originalIndex + 1).padStart(2, "0")}</span>
                <span class="stop-dot" style="background:${kind === "metro" ? line.color : "#2c596d"}"></span>
                <span class="stop-text">
                  <span class="stop-name">${esc(row.name)}${row.transfer ? '<span class="stop-transfer">换</span>' : ""}</span>
                  <span class="stop-sub">${esc(row.districtName || "")}${row.estimated ? " · 估算" : ""}</span>
                </span>
                <span class="stop-rent">${row.rent == null ? "—" : `${row.estimated ? "≈ " : ""}¥${row.rent.toFixed(2)}`}<small>${row.rent == null ? "" : "元/㎡·月"}</small></span>
              </button>`
          )
          .join("")
      : '<p class="line-panel-empty">这条线的站点信息还没有收录。</p>';
    dom.linePanelBody.innerHTML = `
      <button class="line-back" type="button" data-action="line-back">← 全部线路</button>
      <div class="line-title">${lineSymbol(kind, line)}<h2>${esc(line.name)}</h2></div>
      <div class="line-stats">
        <div class="line-stat"><strong>${rows.length}</strong><span>站点</span></div>
        <div class="line-stat"><strong>${transferCount}</strong><span>换乘 / 衔接</span></div>
        <div class="line-stat"><strong>${ridership == null ? "—" : ridership.toFixed(1)}</strong><span>日均客流</span></div>
        <div class="line-stat"><strong>${rentMedian == null ? "—" : rentMedian.toFixed(1)}</strong><span>中位租金</span></div>
      </div>
      <p class="line-caption">${kind === "metro" ? (ridership == null ? "客流：暂无完整公开口径。" : `客流：2025 年日均 ${ridership.toFixed(2)} 万人次（公开年报/整理）。`) : ""}站点参考租金=所在区县/镇街近 3 个月均值${estimatedCount ? `，${estimatedCount} 站为城市均值估算` : ""}。</p>
      ${stopSortControl}
      <div class="stop-list${stopSort === "rent" ? " is-rent-sorted" : ""}">${stopHtml}</div>
      <p class="line-footnote">${kind === "metro" ? "日均客流只列有公开数据的线路；" : ""}参考租金为区县/镇街均值，不是房源级实测。</p>`;
    dom.linePanelBody.scrollTop = 0;
  }

  function styleLineStop(marker, selected) {
    marker.setStyle({
      radius: selected ? 5.5 : 3.4,
      color: selected ? "#102f3e" : "#ffffff",
      weight: selected ? 1.8 : 1.1,
      fillColor: selected ? "#0d5065" : marker._baseColor,
      fillOpacity: 1,
    });
  }

  function syncLineStops() {
    lineStopsLayer.clearLayers();
    lineStopMarkers = [];
    selectedLineStopMarker = null;
    if (!selectedLine) {
      if (map.hasLayer(lineStopsLayer)) map.removeLayer(lineStopsLayer);
      return;
    }
    const { kind, line } = selectedLine;
    const rows = lineStopRows(kind, line);
    const baseColor = kind === "metro" ? line.color : "#2c596d";
    (line.stops || []).forEach((stop, index) => {
      const marker = L.circleMarker([stop.lat, stop.lng], {
        pane: "stationsPane",
        radius: 3.4,
        color: "#ffffff",
        weight: 1.1,
        opacity: 1,
        fillColor: baseColor,
        fillOpacity: 1,
        bubblingMouseEvents: false,
        interactive: true,
      });
      marker._baseColor = baseColor;
      const row = rows[index];
      marker.bindTooltip(
        `<span class="tip-title">${esc(row.name)}</span><span class="tip-value">${row.rent == null ? "" : `${row.estimated ? "≈ " : ""}¥${row.rent.toFixed(2)} · `}${esc(row.districtName || "")}</span>`,
        { direction: "top", offset: [0, -4], className: "map-tip", opacity: 1 }
      );
      marker.on("mouseover", () => {
        if (marker !== selectedLineStopMarker) marker.setStyle({ radius: 4.8, fillColor: "#126b82" });
      });
      marker.on("mouseout", () => styleLineStop(marker, marker === selectedLineStopMarker));
      marker.on("click", () => selectLineStop(index));
      lineStopsLayer.addLayer(marker);
      lineStopMarkers.push(marker);
    });
    if (!line.stops || !line.stops.length) {
      if (!map.hasLayer(lineStopsLayer)) lineStopsLayer.addTo(map);
      return;
    }
    const cosLat = Math.cos((line.stops[0].lat * Math.PI) / 180);
    (line.stops || []).forEach((stop, index) => {
      const slot = index % 4;
      const prevStop = line.stops[Math.max(0, index - 1)];
      const nextStop = line.stops[Math.min(line.stops.length - 1, index + 1)];
      const localHorizontal = Math.abs((nextStop.lng - prevStop.lng) * cosLat) >= Math.abs(nextStop.lat - prevStop.lat);
      const baseSide = localHorizontal ? (slot % 2 === 0 ? "top" : "bottom") : slot % 2 === 0 ? "right" : "left";
      const side = `${baseSide}${slot < 2 ? "" : " far"}`;
      const label = L.marker([stop.lat, stop.lng], {
        pane: "stopLabelsPane",
        interactive: false,
        keyboard: false,
        icon: L.divIcon({
          className: "stop-map-label-wrap",
          html: `<span class="stop-map-label ${side}${rows[index] && rows[index].transfer ? " is-transfer" : ""}">${esc(stop.name)}</span>`,
          iconSize: [0, 0],
        }),
      });
      lineStopsLayer.addLayer(label);
    });
    if (!map.hasLayer(lineStopsLayer)) lineStopsLayer.addTo(map);
  }

  function selectLineStop(index) {
    if (!selectedLine) return;
    const row = lineStopRows(selectedLine.kind, selectedLine.line)[index];
    if (!row) return;
    if (selectedLineStopMarker) styleLineStop(selectedLineStopMarker, false);
    selectedLineStopMarker = lineStopMarkers[index] || null;
    if (selectedLineStopMarker) styleLineStop(selectedLineStopMarker, true);
    if (selectedLine.kind === "metro" && row.station) {
      showStation(row.station);
    } else {
      showIntercityStop(row.stop, selectedLine.line);
    }
  }

  function selectLine(kind, line) {
    if (!line) return;
    map.stop();
    closeDetail();
    selectedLine = { kind, line };
    lineContextFids = lineContextFor(kind, line);
    lineMode = kind;
    stopSort = "order";
    linePanelSuppressed = false;
    dom.linePanel.hidden = false;
    if (kind === "metro") dom.toggleMetro.checked = true;
    else dom.toggleIntercity.checked = true;
    renderLineDetail();
    syncLineStops();
    updateZoomUi();
    const coords = kind === "metro" ? line.coords : line.paths.flat();
    const bounds = L.latLngBounds(coords.map(([lng, lat]) => [lat, lng]));
    if (bounds.isValid()) {
      const narrow = window.innerWidth <= 760;
      map.flyToBounds(bounds, {
        paddingTopLeft: narrow ? [10, 58] : [276, 70],
        paddingBottomRight: narrow ? [10, 300] : [22, 24],
        maxZoom: kind === "metro" ? 12.5 : 11,
        duration: 0.65,
      });
    }
  }

  function resetLineSelectionState() {
    selectedLine = null;
    lineContextFids = null;
    selectedLineStopMarker = null;
    lineStopMarkers = [];
    lineStopsLayer.clearLayers();
    if (map.hasLayer(lineStopsLayer)) map.removeLayer(lineStopsLayer);
  }

  function dropLineSelection() {
    if (!selectedLine) return;
    resetLineSelectionState();
    dom.lineTabs.hidden = false;
    if (!dom.linePanel.hidden) renderLinePanelList();
  }

  function backToLineList() {
    map.stop();
    const cityKey = linePanelCityKey;
    resetLineSelectionState();
    closeDetail();
    dom.lineTabs.hidden = false;
    if (!cityKey) {
      dom.linePanel.hidden = true;
      updateZoomUi();
      return;
    }
      lockedCityKey = cityKey;
      cityLockGraceUntil = Date.now() + 1300;
      linePanelSuppressed = false;
    linePanelCityKey = cityKey;
    renderLinePanelList();
    const feature = cityBackdrop.getLayers().find((layer) => layer.feature && layer.feature.properties.key === cityKey);
    if (feature) {
      const narrow = window.innerWidth <= 760;
      map.flyToBounds(feature.getBounds(), {
        paddingTopLeft: narrow ? [10, 58] : [28, 64],
        paddingBottomRight: narrow ? [10, 52] : [24, 38],
        maxZoom: 10.5,
        duration: 0.65,
      });
    } else {
      updateZoomUi();
    }
  }

  function closeLinePanel() {
    map.stop();
    const cityKey = linePanelCityKey;
    resetLineSelectionState();
    closeDetail();
    linePanelSuppressed = true;
    dom.linePanel.hidden = true;
      if (cityKey) {
        lockedCityKey = cityKey;
        cityLockGraceUntil = Date.now() + 1300;
      }
    if (cityKey) {
      const feature = cityBackdrop.getLayers().find((layer) => layer.feature && layer.feature.properties.key === cityKey);
      if (feature) {
        const narrow = window.innerWidth <= 760;
        map.flyToBounds(feature.getBounds(), {
          paddingTopLeft: narrow ? [10, 58] : [28, 64],
          paddingBottomRight: narrow ? [10, 52] : [24, 38],
          maxZoom: 10.5,
          duration: 0.65,
        });
      } else {
        updateZoomUi();
      }
    } else {
      updateZoomUi();
    }
  }

  dom.linePanelBody.addEventListener("click", (event) => {
    const lineSortButton = event.target.closest("[data-line-sort]");
    if (lineSortButton) {
      lineSort = lineSortButton.dataset.lineSort;
      renderLinePanelList();
      return;
    }
    const stopSortButton = event.target.closest("[data-stop-sort]");
    if (stopSortButton) {
      stopSort = stopSortButton.dataset.stopSort;
      renderLineDetail();
      return;
    }
    const back = event.target.closest('[data-action="line-back"]');
    if (back) {
      backToLineList();
      return;
    }
    const option = event.target.closest(".line-option");
    if (option) {
      const lists = getLineLists(linePanelCityKey);
      if (!lists) return;
      const kind = option.dataset.kind;
      const list = kind === "rail" ? lists.rail : lists.metro;
      const line = list[Number(option.dataset.index)];
      if (line) selectLine(kind, line);
      return;
    }
    const stopButton = event.target.closest(".stop-row");
    if (stopButton) selectLineStop(Number(stopButton.dataset.stopIndex));
  });
  dom.lineTabs.addEventListener("click", (event) => {
    const tab = event.target.closest(".line-tab");
    if (!tab) return;
    lineMode = tab.dataset.lineTab;
    renderLinePanelList();
  });
  dom.linePanelClose.addEventListener("click", closeLinePanel);

  function updateLinePanelVisibility() {
    if (selectedLine) {
      if (dom.linePanel.hidden) dom.linePanel.hidden = false;
      return;
    }
    const active = activeCityFeature();
    if (!active) {
      if (!dom.linePanel.hidden) dom.linePanel.hidden = true;
      linePanelCityKey = null;
      return;
    }
    if (linePanelSuppressed) return;
    const lists = getLineLists(active.properties.key);
    if (!lists || lists.metro.length + lists.rail.length === 0) {
      dom.linePanel.hidden = true;
      linePanelCityKey = null;
      return;
    }
    if (linePanelCityKey !== active.properties.key || dom.linePanel.hidden) {
      linePanelCityKey = active.properties.key;
      lineMode = lineMode === "metro" && !lists.metro.length && lists.rail.length ? "rail" : lineMode;
      dom.linePanel.hidden = false;
      renderLinePanelList();
    }
  }

  // ---------- zoom-driven styling ----------

  function updateZoomUi() {
    const zoom = map.getZoom();
    const active = activeCityFeature();
    dom.map.dataset.zoom = String(zoom);
    dom.map.classList.toggle("is-city", Boolean(active) || Boolean(selectedLine));

    const showDistrictLabels = zoom >= 9.25 && dom.toggleRent.checked;
    if (showDistrictLabels) {
      if (!map.hasLayer(districtLabelLayer)) districtLabelLayer.addTo(map);
      const activeKey = active ? active.properties.key : null;
      districtLabelMarkers.forEach((marker) => {
        let visible = true;
        if (lineContextFids) visible = lineContextFids.has(marker._fid);
        else if (activeKey) visible = marker._cityKey === activeKey;
        marker.setOpacity(visible ? 1 : 0);
      });
    } else if (map.hasLayer(districtLabelLayer)) {
      map.removeLayer(districtLabelLayer);
    }
    if (zoom < 9.25) {
      if (!map.hasLayer(cityLabelLayer)) cityLabelLayer.addTo(map);
    } else if (map.hasLayer(cityLabelLayer)) {
      map.removeLayer(cityLabelLayer);
    }

    const metroWeight = zoom < 8.5 ? 1.4 : zoom < 9.25 ? 1.8 : zoom < 10.5 ? 2.9 : zoom < 11.5 ? 3.3 : 3.8;
    metroRecords.forEach(({ line, casing, colorLayer }) => {
      const thin = /APM|云巴|有轨电车|支线/.test(line.name);
      const weight = thin ? Math.max(1.2, metroWeight * 0.6) : metroWeight;
      colorLayer.setStyle({ weight });
      casing.setStyle({ weight: weight + (thin ? 2.2 : 2.8) });
    });

    const intercityWeight = zoom < 8.5 ? 1.35 : zoom < 9.25 ? 1.7 : 2.15;
    intercityPolylines.forEach(({ casing, line }) => {
      line.setStyle({ weight: intercityWeight });
      casing.setStyle({ weight: intercityWeight + 2.5 });
    });

    districtLayer.eachLayer((layer) => {
      if (layer === selectedDistrictLayer) layer.setStyle(selectedDistrictStyle(layer.feature));
      else layer.setStyle(baseDistrictStyle(layer.feature));
    });

    syncMetro();
    syncIntercity();
    syncStations();
    updateBadges();
    dom.legend.hidden = !dom.toggleRent.checked;
    updateLinePanelVisibility();
  }

  map.on("zoomend", updateZoomUi);
  map.on("moveend", updateZoomUi);

  // ---------- detail card ----------

  function formatDelta(mom) {
    if (mom === null || mom === undefined) return "";
    const direction = mom > 0 ? "up" : mom < 0 ? "down" : "up";
    const arrow = mom > 0 ? "↑" : mom < 0 ? "↓" : "—";
    const sign = mom > 0 ? "+" : "";
    return `<span class="delta ${direction}">${arrow} ${sign}${mom.toFixed(2)}% 环比</span>`;
  }

  function showDistrict(feature) {
    const p = feature.properties;
    const report = reports[p.cityKey];
    const kind = p.level === "town" ? "镇街" : p.cityKey === "macau" ? "堂区" : p.cityKey === "hongkong" ? "区" : "区县";
    const close = '<button class="detail-close" type="button" data-action="close-detail" aria-label="关闭详情">×</button>';
    const source = `
      <div class="detail-source">
        <a href="${esc(report.url)}" target="_blank" rel="noopener">${esc(report.sourceName || "中国房价行情")} · ${esc(report.city)}房租（${esc(report.displayPeriod || meta.monthLabel)}）↗</a>
        <p>${p.estimated ? "城市均值估算，不是实测样本。" : esc(report.dataNote || "近 3 个月平均挂牌租金，非成交价。")}</p>
      </div>`;
    const rentText = p.rent === null ? "暂无" : `${p.estimated ? "≈ " : ""}${p.rent.toFixed(2)}`;
    const subline = p.estimated
      ? '<span class="detail-mini">暂无公开挂牌样本 · 暂用全市近 3 个月均值估算</span>'
      : p.mom === null
        ? `<span class="detail-mini">${esc(report.rentNote || "近 3 个月均值")}</span>`
        : `${formatDelta(p.mom)}<span class="detail-mini">较上月</span>`;
    dom.detail.innerHTML = `
      ${close}
      <p class="detail-kicker">${esc(p.city)} · ${kind}</p>
      <h2>${esc(p.name)}</h2>
      <div class="big-rent"><strong>${rentText}</strong><small>${esc(meta.unit)}</small>${p.estimated ? '<span class="estimate-tag">估算</span>' : ""}</div>
      <div class="delta-row">${subline}</div>
      ${source}`;
    dom.detail.hidden = false;
    dom.detail.scrollTop = 0;
  }

  function showStation(station) {
    const chips = station.lines
      .map(
        (lineName) =>
          `<span class="line-chip"><i style="background:${lineColorByName.get(lineName) || "#507889"}"></i>${esc(lineName)}</span>`
      )
      .join("");
    const intercityChips = (station.intercityLines || [])
      .map(
        (lineName) =>
          `<span class="line-chip is-rail"><i style="background:#2c596d"></i>${esc(lineName)}</span>`
      )
      .join("");
    const rent = typeof station.rent === "number" ? station.rent : null;
    dom.detail.innerHTML = `
      <button class="detail-close" type="button" data-action="close-detail" aria-label="关闭详情">×</button>
      <p class="detail-kicker">${esc(station.city)} · 地铁站</p>
      <h2>${esc(station.name)}</h2>
      <div class="big-rent"><strong>${rent == null ? "—" : `${station.rentEstimated ? "≈ " : ""}${rent.toFixed(2)}`}</strong><small>${esc(meta.unit)}</small>${station.rentEstimated ? '<span class="estimate-tag">估算</span>' : ""}</div>
      <div class="delta-row"><span class="detail-mini">站点参考租金 · 按${esc(station.districtName || "所在区域")}均值</span></div>
      <div class="station-lines">${chips}</div>
      ${intercityChips ? `<div class="station-lines">${intercityChips}</div>` : ""}
      <div class="station-note">站点参考租金取所在区县/镇街均值，不是 800 米房源实测。${station.intercityLines && station.intercityLines.length ? `可衔接城际：${esc(station.intercityLines.join("、"))}。` : ""}</div>
      <p class="detail-credit">线路与站点：高德地铁图 · 城际：OpenStreetMap（原型）</p>`;
    dom.detail.hidden = false;
    dom.detail.scrollTop = 0;
  }

  function showIntercityStop(stop, rail) {
    const transferStation = stop.metroStationId != null ? stations[stop.metroStationId] : null;
    const metroChips = transferStation
      ? transferStation.lines
          .map(
            (lineName) =>
              `<span class="line-chip"><i style="background:${lineColorByName.get(lineName) || "#507889"}"></i>${esc(lineName)}</span>`
          )
          .join("")
      : "";
    const relationWord = stop.metroTransferKind === "nearby" ? "邻近衔接" : "换乘";
    const transferLine = transferStation
      ? `<p class="detail-mini">${relationWord}：${esc(transferStation.name)}（${esc(transferStation.districtName || transferStation.city)}）</p>`
      : '<p class="detail-mini">暂未匹配到地铁换乘站。</p>';
    dom.detail.innerHTML = `
      <button class="detail-close" type="button" data-action="close-detail" aria-label="关闭详情">×</button>
      <p class="detail-kicker">${esc(stop.city)} · 城际站</p>
      <h2>${esc(stop.name)}</h2>
      <div class="big-rent"><strong>${stop.rentEstimated ? "≈ " : ""}${stop.rent.toFixed(2)}</strong><small>${esc(meta.unit)}</small>${stop.rentEstimated ? '<span class="estimate-tag">估算</span>' : ""}</div>
      <div class="delta-row"><span class="detail-mini">站点参考租金 · 按${esc(stop.districtName)}均值</span></div>
      <div class="station-lines"><span class="line-chip is-rail"><i style="background:#2c596d"></i>${esc(rail.name)}</span>${metroChips}</div>
      ${transferLine}
      <div class="station-note">参考租金取所在区县/镇街均值，不是 800 米房源实测。</div>
      <p class="detail-credit">城际线位与站名：OpenStreetMap（ODbL） · 原型展示</p>`;
    dom.detail.hidden = false;
    dom.detail.scrollTop = 0;
  }

  function clearSelection() {
    if (selectedDistrictLayer) {
      selectedDistrictLayer.closeTooltip();
      selectedDistrictLayer.setStyle(baseDistrictStyle(selectedDistrictLayer.feature));
      selectedDistrictLayer = null;
    }
    if (selectedStationMarker) {
      selectedStationMarker.closeTooltip();
      applyStationStyle(selectedStationMarker, false);
      selectedStationMarker = null;
    }
    if (selectedLineStopMarker) {
      styleLineStop(selectedLineStopMarker, false);
      selectedLineStopMarker = null;
    }
  }

  function closeDetail() {
    clearSelection();
    dom.detail.hidden = true;
    dom.detail.innerHTML = "";
  }

  function selectDistrict(feature, layer, options) {
    options = options || {};
    if (selectedLine) {
      dropLineSelection();
      updateZoomUi();
    }
    if (selectedDistrictLayer && selectedDistrictLayer !== layer) {
      selectedDistrictLayer.closeTooltip();
      selectedDistrictLayer.setStyle(baseDistrictStyle(selectedDistrictLayer.feature));
    }
    if (selectedStationMarker) {
      selectedStationMarker.closeTooltip();
      applyStationStyle(selectedStationMarker, false);
      selectedStationMarker = null;
    }
    selectedDistrictLayer = layer;
    layer.setStyle(selectedDistrictStyle(feature));
    layer.bringToFront();
      showDistrict(feature);
      lockedCityKey = feature.properties.cityKey;
      cityLockGraceUntil = Date.now() + 1300;
    if (options.fly || map.getZoom() < 9.25) flyToLayer(layer);
  }

  function selectStation(station, marker) {
    if (selectedDistrictLayer) {
      selectedDistrictLayer.closeTooltip();
      selectedDistrictLayer.setStyle(baseDistrictStyle(selectedDistrictLayer.feature));
      selectedDistrictLayer = null;
    }
    if (selectedStationMarker && selectedStationMarker !== marker) {
      applyStationStyle(selectedStationMarker, false);
    }
    selectedStationMarker = marker;
    applyStationStyle(marker, true);
    showStation(station);
  }

  dom.detail.addEventListener("click", (event) => {
    const button = event.target.closest('[data-action="close-detail"]');
    if (button) closeDetail();
  });

  // ---------- camera + layer controls ----------

  function flyToLayer(layer) {
    const narrow = window.innerWidth <= 760;
    map.stop();
    map.flyToBounds(layer.getBounds(), {
      paddingTopLeft: narrow ? [10, 58] : [278, 64],
      paddingBottomRight: narrow ? [10, 300] : [326, 24],
      maxZoom: 11,
      duration: 0.65,
    });
  }

  function fitOverview(animate) {
    const narrow = window.innerWidth <= 760;
    map.stop();
    const options = {
      paddingTopLeft: narrow ? [8, 56] : [26, 62],
      paddingBottomRight: narrow ? [8, 58] : [24, 42],
      maxZoom: 8.25,
    };
    if (animate) map.flyToBounds(prdBounds, Object.assign({}, options, { duration: 0.65 }));
    else map.fitBounds(prdBounds, options);
  }

  function focusCity(cityKey) {
    const feature = cityBackdrop.getLayers().find((layer) => layer.feature && layer.feature.properties.key === cityKey);
    if (!feature) return;
    map.stop();
    resetLineSelectionState();
    linePanelSuppressed = false;
    linePanelCityKey = null;
    lineMode = "metro";
    lineSort = "default";
    stopSort = "order";
    dom.lineTabs.hidden = false;
    dom.linePanel.hidden = true;
      closeDetail();
      lockedCityKey = cityKey;
      cityLockGraceUntil = Date.now() + 1300;
    const narrow = window.innerWidth <= 760;
    map.flyToBounds(feature.getBounds(), {
      paddingTopLeft: narrow ? [10, 58] : [282, 64],
      paddingBottomRight: narrow ? [10, 52] : [20, 32],
      maxZoom: 10.5,
      duration: 0.65,
    });
  }

  function resetOverview() {
    resetLineSelectionState();
    lockedCityKey = null;
    lineMode = "metro";
    lineSort = "default";
    stopSort = "order";
    linePanelSuppressed = false;
    linePanelCityKey = null;
    dom.linePanel.hidden = true;
    dom.lineTabs.hidden = false;
    closeDetail();
    closeLayers();
    closeSearch();
    fitOverview(true);
  }

  $("brandHome").addEventListener("click", (event) => {
    event.preventDefault();
    resetOverview();
  });

  dom.toggleRent.addEventListener("change", () => {
    if (dom.toggleRent.checked) {
      districtLayer.addTo(map);
      if (selectedDistrictLayer) selectedDistrictLayer.bringToFront();
    } else {
      map.removeLayer(districtLayer);
    }
    updateZoomUi();
  });

  dom.toggleMetro.addEventListener("change", () => {
    if (!dom.toggleMetro.checked && selectedLine && selectedLine.kind === "metro") {
      resetLineSelectionState();
      dom.lineTabs.hidden = false;
      renderLinePanelList();
    }
    updateZoomUi();
  });

  dom.toggleIntercity.addEventListener("change", () => {
    if (!dom.toggleIntercity.checked && selectedLine && selectedLine.kind === "rail") {
      resetLineSelectionState();
      dom.lineTabs.hidden = false;
      renderLinePanelList();
    }
    updateZoomUi();
  });

  dom.toggleStations.addEventListener("change", updateZoomUi);
  dom.toggleAirports.addEventListener("change", () => {
    if (dom.toggleAirports.checked) airportLayer.addTo(map);
    else map.removeLayer(airportLayer);
  });

  function closeLayers() {
    dom.layers.hidden = true;
    dom.openLayers.setAttribute("aria-expanded", "false");
  }

  dom.openLayers.addEventListener("click", () => {
    const opening = dom.layers.hidden;
    closeSearch();
    dom.layers.hidden = !opening;
    dom.openLayers.setAttribute("aria-expanded", String(opening));
  });

  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest("#layersPanel") && !event.target.closest("#openLayers")) closeLayers();
    if (!event.target.closest(".search-wrap")) closeSearch();
  });

  // ---------- search: cities, districts, towns, metro stations ----------

  const searchIndex = [];
  cities.features.forEach((feature) => {
    const p = feature.properties;
    searchIndex.push({
      type: "city",
      name: p.short,
      label: "城市",
    sub: "大湾区",
      text: `${p.short} ${p.name}`.toLowerCase().replace(/\s+/g, ""),
      cityKey: p.key,
    });
  });
  districts.features.forEach((feature) => {
    const p = feature.properties;
    const type = p.level === "town" ? "town" : "district";
    searchIndex.push({
      type,
      name: p.name,
      label: type === "town" ? "镇街" : "区县",
      sub: p.city,
      text: `${p.name} ${p.city}`.toLowerCase().replace(/\s+/g, ""),
      feature,
      layer: districtLayerByFid.get(p.fid),
    });
  });
  stations.forEach((station) => {
    searchIndex.push({
      type: "station",
      name: station.name,
      label: "地铁站",
      sub: station.city,
      text: `${station.name} ${station.city} 地铁站`.toLowerCase().replace(/\s+/g, ""),
      station,
      marker: stationMarkerByStation.get(station),
    });
  });

  function findMatches(query) {
    const q = query.trim().toLowerCase().replace(/\s+/g, "");
    if (!q) return [];
    const typeOrder = { city: 0, district: 1, town: 2, station: 3 };
    return searchIndex
      .map((item) => {
        const at = item.text.indexOf(q);
        if (at === -1) return null;
        const nameAt = item.name.toLowerCase().replace(/\s+/g, "").indexOf(q);
        let rank = nameAt === 0 ? (item.name.length <= q.length + 1 ? 0 : 1) : nameAt > 0 ? 2 : 3;
        if (item.type === "city" && item.name === q) rank = -1;
        return { item, score: (rank + 3) * 10 + typeOrder[item.type], length: item.name.length };
      })
      .filter(Boolean)
      .sort((a, b) => a.score - b.score || a.length - b.length)
      .slice(0, 12)
      .map((entry) => entry.item);
  }

  function highlightSearch(index) {
    searchActive = index;
    searchResults.querySelectorAll(".search-item").forEach((el, i) => {
      el.classList.toggle("is-active", i === index);
      if (i === index) {
        el.scrollIntoView({ block: "nearest" });
        dom.search.setAttribute("aria-activedescendant", el.id);
      }
    });
  }

  function renderSearch(query) {
    const q = query.trim();
    dom.searchClear.hidden = !q;
    if (!q) {
      searchList = [];
      searchActive = -1;
      dom.searchResults.hidden = true;
      dom.search.setAttribute("aria-expanded", "false");
      dom.search.removeAttribute("aria-activedescendant");
      return;
    }
    searchList = findMatches(q);
    if (!searchList.length) {
      dom.searchResults.innerHTML = '<div class="search-empty">没找到。换个词试试：南山、虎门、世界之窗。</div>';
    } else {
      dom.searchResults.innerHTML = searchList
        .map(
          (item, index) => `
            <button class="search-item" type="button" role="option" id="search-option-${index}" data-index="${index}">
              <span class="result-type type-${item.type}">${item.label}</span>
              <span class="result-main"><strong>${esc(item.name)}</strong><small>${esc(item.sub)}</small></span>
            </button>`
        )
        .join("");
    }
    dom.searchResults.hidden = false;
    dom.search.setAttribute("aria-expanded", "true");
    highlightSearch(searchList.length ? 0 : -1);
    if (!searchList.length) dom.search.removeAttribute("aria-activedescendant");
  }

  function closeSearch() {
    searchList = [];
    searchActive = -1;
    dom.searchResults.hidden = true;
    dom.search.setAttribute("aria-expanded", "false");
    dom.search.removeAttribute("aria-activedescendant");
  }

  function chooseSearch(item) {
    if (!item) return;
    dom.search.value = item.name;
    dom.searchClear.hidden = false;
    closeSearch();
    dom.search.blur();
    if (item.type === "city") {
      focusCity(item.cityKey);
      return;
    }
    if (item.type === "station") {
      if (selectedLine) {
        resetLineSelectionState();
        dom.lineTabs.hidden = false;
        updateZoomUi();
      }
      dom.toggleStations.checked = true;
      if (!dom.toggleMetro.checked) {
        dom.toggleMetro.checked = true;
      }
      updateZoomUi();
      selectStation(item.station, item.marker);
      map.stop();
      map.flyTo([item.station.lat, item.station.lng], Math.max(map.getZoom(), 11.25), {
        duration: 0.65,
      });
      return;
    }
    if (!dom.toggleRent.checked) {
      dom.toggleRent.checked = true;
      districtLayer.addTo(map);
      updateZoomUi();
    }
    selectDistrict(item.feature, item.layer, { fly: true });
  }

  dom.search.addEventListener("input", () => renderSearch(dom.search.value));
  dom.search.addEventListener("focus", () => {
    if (dom.search.value.trim()) renderSearch(dom.search.value);
  });
  dom.search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && searchList.length) {
      event.preventDefault();
      highlightSearch((searchActive + 1) % searchList.length);
    } else if (event.key === "ArrowUp" && searchList.length) {
      event.preventDefault();
      highlightSearch((searchActive - 1 + searchList.length) % searchList.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (searchList.length) chooseSearch(searchList[searchActive >= 0 ? searchActive : 0]);
    } else if (event.key === "Escape") {
      closeSearch();
      dom.search.blur();
    }
  });
  dom.searchClear.addEventListener("click", () => {
    dom.search.value = "";
    dom.searchClear.hidden = true;
    closeSearch();
    dom.search.focus();
  });
  dom.searchResults.addEventListener("click", (event) => {
    const button = event.target.closest(".search-item");
    if (!button) return;
    chooseSearch(searchList[Number(button.dataset.index)]);
  });

  // ---------- data notes ----------

  const noteTitles = ["房租口径", "覆盖与留白", "港澳口径", "地铁与城际", "客流与排序", "底图与边界", "授权提醒"];

  function buildNotes() {
    const sourceLinks = Object.values(reports)
      .map(
        (report) =>
          `<a href="${esc(report.url)}" target="_blank" rel="noopener">${esc(report.city)} · ${esc(report.displayPeriod || meta.monthLabel)}</a>`
      )
      .join("");
    $("notesBody").innerHTML = meta.notes
      .map((note, index) => {
        const links = index === 0 ? `<div class="source-links">${sourceLinks}</div>` : "";
        return `
          <div class="note-card">
            <h3><span>0${index + 1}</span>${esc(noteTitles[index] || "补充")}</h3>
            <div><p>${esc(note)}</p>${links}</div>
          </div>`;
      })
      .join("");
  }

  function openNotes() {
    closeLayers();
    closeSearch();
    if (typeof dom.dialog.showModal === "function") dom.dialog.showModal();
    else dom.dialog.setAttribute("open", "");
  }

  dom.openNotes.addEventListener("click", openNotes);
  dom.dialog.addEventListener("click", (event) => {
    if (event.target === dom.dialog) dom.dialog.close();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || dom.dialog.open) return;
    if (!dom.layers.hidden) {
      closeLayers();
    } else if (!dom.searchResults.hidden) {
      closeSearch();
    } else if (!dom.detail.hidden) {
      closeDetail();
    } else if (!dom.linePanel.hidden) {
      if (selectedLine) backToLineList();
      else closeLinePanel();
    }
  });

  // ---------- boot ----------

  buildNotes();
  fitOverview(false);
  map.setMinZoom(map.getZoom());
  updateZoomUi();
})();
