'use client';

import { useEffect, useRef } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { basemapStyleForCurrentTheme } from '@/lib/map-style';
import type { RouteAlong } from '@/lib/route-stats';
import { eventColor, inSentence, miles, rideWord } from './event-style';

// The route on a map: the line coloured by average bumpiness (the same
// colour stops as a single ride's map), and one circle per stretch for
// each kind of event, sized by how many rides it happened on.

const LINE_COLOR: maplibregl.ExpressionSpecification = [
  'case',
  ['<', ['get', 'bumpiness'], 0],
  '#8a8a99', // no data
  [
    'interpolate',
    ['linear'],
    ['get', 'bumpiness'],
    0.0, '#00cc00',
    0.5, '#ffbb00',
    1.0, '#ff7700',
    1.5, '#dd2222',
    2.0, '#aa00dd',
  ],
];

// Same bucket edges as the ride map, so neighbouring stretches of the
// same colour join into one line feature.
function bucket(g: number | null): number {
  if (g === null) return -1;
  return g < 0.25 ? 0 : g < 0.75 ? 1 : g < 1.25 ? 2 : g < 1.75 ? 3 : 4;
}

export type MapFocus = { lat: number; lon: number; text: string };

const layerId = (key: string) => `ev-${key}`;

export function AlongMap({
  along,
  visible,
  activeBin,
  focus,
}: {
  along: RouteAlong;
  visible: ReadonlySet<string>;
  activeBin: number | null;
  focus: MapFocus | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const readyRef = useRef(false);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const cursorRef = useRef<((bin: number | null) => void) | null>(null);
  // Latest props, for the load handler to apply once the style is in.
  const latest = useRef({ visible, activeBin });
  latest.current = { visible, activeBin };

  const popupNode = (text: string) => {
    // textContent, never HTML: labels are the rider's own text.
    const el = document.createElement('div');
    el.textContent = text;
    el.style.color = '#18181b';
    el.style.font = '12px system-ui, sans-serif';
    return el;
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || along.bins.length === 0) return;
    const { bins, binM } = along;

    // Line runs.
    const lines: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    let coords: [number, number][] = [];
    let sum = 0;
    let count = 0;
    let cur = -2;
    const flush = () => {
      if (coords.length >= 2) {
        lines.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: coords },
          properties: { bumpiness: cur === -1 ? -1 : sum / count },
        });
      }
    };
    for (const b of bins) {
      const k = bucket(b.bumpiness);
      if (k !== cur && cur !== -2) {
        // Close this run on the new point so runs meet end to end.
        coords.push([b.lon, b.lat]);
        flush();
        coords = [];
        sum = 0;
        count = 0;
      }
      cur = k;
      coords.push([b.lon, b.lat]);
      sum += b.bumpiness ?? 0;
      count += 1;
    }
    flush();

    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const b of bins) {
      minLat = Math.min(minLat, b.lat);
      maxLat = Math.max(maxLat, b.lat);
      minLon = Math.min(minLon, b.lon);
      maxLon = Math.max(maxLon, b.lon);
    }

    const map = new maplibregl.Map({
      container: el,
      style: basemapStyleForCurrentTheme(),
      bounds: [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      fitBoundsOptions: { padding: 40, maxZoom: 16 },
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    map.on('load', () => {
      map.addSource('route', { type: 'geojson', data: { type: 'FeatureCollection', features: lines } });
      map.addLayer({
        id: 'route-casing',
        type: 'line',
        source: 'route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.55 },
      });
      map.addLayer({
        id: 'route',
        type: 'line',
        source: 'route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': LINE_COLOR, 'line-width': 4 },
      });

      // Bigger, commoner kinds underneath; rarer ones on top.
      const kinds = [...along.events].sort(
        (p, q) =>
          q.eventsPerBin.reduce((s, v) => s + v, 0) - p.eventsPerBin.reduce((s, v) => s + v, 0),
      );
      for (const ev of kinds) {
        const most = Math.max(2, ...ev.ridesPerBin);
        const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
        ev.ridesPerBin.forEach((rides, i) => {
          if (rides === 0) return;
          features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [bins[i].lon, bins[i].lat] },
            properties: {
              rides,
              text: `Mile ${miles(bins[i].atM + binM / 2)}: ${inSentence(ev.key, ev.label)} on ${rideWord(rides)}`,
            },
          });
        });
        if (features.length === 0) continue;
        const id = layerId(ev.key);
        map.addSource(id, { type: 'geojson', data: { type: 'FeatureCollection', features } });
        map.addLayer({
          id,
          type: 'circle',
          source: id,
          layout: { visibility: latest.current.visible.has(ev.key) ? 'visible' : 'none' },
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['get', 'rides'], 1, 4, most, 13],
            'circle-color': eventColor(ev.key),
            'circle-opacity': 0.85,
            'circle-stroke-color': '#ffffff',
            'circle-stroke-width': 2,
          },
        });
        map.on('mousemove', id, (e) => {
          const f = e.features?.[0];
          if (!f) return;
          map.getCanvas().style.cursor = 'pointer';
          popupRef.current?.remove();
          popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 12 })
            .setLngLat((f.geometry as GeoJSON.Point).coordinates as [number, number])
            .setDOMContent(popupNode(String(f.properties?.text ?? '')))
            .addTo(map);
        });
        map.on('mouseleave', id, () => {
          map.getCanvas().style.cursor = '';
          popupRef.current?.remove();
          popupRef.current = null;
        });
      }

      // Follows the chart's crosshair.
      map.addSource('cursor', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      // A hollow ring, so the event circle under it stays visible.
      map.addLayer({
        id: 'cursor-halo',
        type: 'circle',
        source: 'cursor',
        paint: {
          'circle-radius': 15,
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 6,
        },
      });
      map.addLayer({
        id: 'cursor',
        type: 'circle',
        source: 'cursor',
        paint: {
          'circle-radius': 15,
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#3b5dff',
          'circle-stroke-width': 3,
        },
      });

      readyRef.current = true;
      setCursor(latest.current.activeBin);
    });

    const setCursor = (bin: number | null) => {
      const src = map.getSource('cursor') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      const b = bin !== null ? bins[bin] : undefined;
      src.setData({
        type: 'FeatureCollection',
        features: b
          ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [b.lon, b.lat] }, properties: {} }]
          : [],
      });
    };
    cursorRef.current = setCursor;

    return () => {
      readyRef.current = false;
      cursorRef.current = null;
      popupRef.current = null;
      mapRef.current = null;
      map.remove();
    };
  }, [along]);

  useEffect(() => {
    if (readyRef.current) cursorRef.current?.(activeBin);
  }, [activeBin]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    for (const ev of along.events) {
      if (map.getLayer(layerId(ev.key))) {
        map.setLayoutProperty(layerId(ev.key), 'visibility', visible.has(ev.key) ? 'visible' : 'none');
      }
    }
  }, [visible, along]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focus) return;
    map.flyTo({ center: [focus.lon, focus.lat], zoom: Math.max(map.getZoom(), 16) });
    popupRef.current?.remove();
    popupRef.current = new maplibregl.Popup({ closeButton: true, offset: 12 })
      .setLngLat([focus.lon, focus.lat])
      .setDOMContent(popupNode(focus.text))
      .addTo(map);
  }, [focus]);

  return (
    <div
      ref={containerRef}
      className="h-[420px] w-full overflow-hidden rounded-lg border border-border"
      role="img"
      aria-label="Map of the route, coloured by average bumpiness, with a circle wherever events happen"
    />
  );
}
