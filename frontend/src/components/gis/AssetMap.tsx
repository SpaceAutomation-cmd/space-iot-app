'use client';

/**
 * OpenStreetMap / Leaflet map for the GIS Command Area Map. Client only: Leaflet is imported inside
 * an effect (the page also loads this component with dynamic(..., { ssr: false })), the map is
 * created once per mount, resized with invalidateSize() when its box changes, and removed on unmount.
 *
 * Safety: marker icons and popups are DOM nodes (document.createElement + textContent, see
 * lib/assetOverview.ts buildPopupNode). No database string is ever put into HTML. Tiles come from
 * https://{a,b,c}.tile.openstreetmap.org, which the app CSP already allows (img-src).
 *
 * The view is fitted when the SET of plotted assets changes (filters, scope), not on every live
 * update, so live colour changes never move the map under the user.
 */
import { useEffect, useRef, useState } from 'react';
import type * as Leaflet from 'leaflet';
import { HEALTH_COLORS, MapAsset, buildPopupNode, mapView } from '@/lib/assetOverview';

export interface AssetMapProps {
  /** Assets with a position (unmapped ones are listed by the page, never plotted). */
  assets: MapAsset[];
  /** Pan / zoom to this asset and open its popup whenever focusNonce changes. */
  focusKey: string | null;
  focusNonce: number;
}

const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; OpenStreetMap contributors';

/** Marker element: a rounded square with "4G" for controller sites, a circle with "W" for wells. */
function markerElement(asset: MapAsset): HTMLElement {
  const el = document.createElement('div');
  el.className = `spaceiot-marker spaceiot-marker-${asset.kind === 'ground' ? 'well' : 'site'}`;
  el.style.background = HEALTH_COLORS[asset.health];
  el.textContent = asset.kind === 'ground' ? 'W' : '4G';
  el.setAttribute('aria-hidden', 'true');
  return el;
}

export default function AssetMap({ assets, focusKey, focusNonce }: AssetMapProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const libRef = useRef<typeof Leaflet | null>(null);
  const layerRef = useRef<Leaflet.LayerGroup | null>(null);
  const markersRef = useRef<Map<string, Leaflet.Marker>>(new Map());
  const fittedRef = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Create the map once (client only).
  useEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let raf = 0;
    const markers = markersRef.current;
    import('leaflet')
      .then((mod) => {
        const L = ((mod as unknown as { default?: typeof Leaflet }).default ?? mod) as typeof Leaflet;
        const box = boxRef.current;
        if (cancelled || !box || mapRef.current) return;
        const view = mapView([]);
        const map = L.map(box, { zoomControl: true, attributionControl: true, worldCopyJump: true });
        if (view.kind !== 'bounds') map.setView(view.center, view.zoom);
        L.tileLayer(TILE_URL, { subdomains: 'abc', maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
        libRef.current = L;
        mapRef.current = map;
        layerRef.current = L.layerGroup().addTo(map);
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => mapRef.current?.invalidateSize()); });
          observer.observe(box);
        }
        raf = requestAnimationFrame(() => map.invalidateSize());
        setReady(true);
      })
      .catch(() => { if (!cancelled) setLoadError('The map could not be loaded. Check your connection and reload the page.'); });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
      markers.clear();
      layerRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      libRef.current = null;
      fittedRef.current = null;
    };
  }, []);

  // Markers (redrawn on every data change; cheap at fleet sizes).
  useEffect(() => {
    const L = libRef.current;
    const layer = layerRef.current;
    const map = mapRef.current;
    if (!ready || !L || !layer || !map) return;
    const openKey = [...markersRef.current.entries()].find(([, m]) => m.isPopupOpen())?.[0] ?? null;
    layer.clearLayers();
    markersRef.current.clear();
    for (const a of assets) {
      if (!a.position) continue;
      const icon = L.divIcon({ html: markerElement(a), className: 'spaceiot-marker-wrap', iconSize: [28, 28], iconAnchor: [14, 14], popupAnchor: [0, -14] });
      const marker = L.marker([a.position.latitude, a.position.longitude], { icon, title: a.name, keyboard: true, riseOnHover: true });
      marker.bindPopup(() => buildPopupNode(document, a), { maxWidth: 300, minWidth: 220 });
      marker.addTo(layer);
      markersRef.current.set(a.key, marker);
    }
    if (openKey) markersRef.current.get(openKey)?.openPopup();

    // Fit only when the set of plotted assets changes.
    const signature = assets.filter((a) => a.position).map((a) => a.key).sort().join('|');
    if (fittedRef.current !== signature) {
      fittedRef.current = signature;
      const view = mapView(assets.filter((a) => a.position).map((a) => a.position!));
      if (view.kind === 'bounds') map.fitBounds(view.bounds, { padding: [40, 40], maxZoom: 15 });
      else map.setView(view.center, view.zoom);
    }
  }, [assets, ready]);

  // Focus from the side list.
  useEffect(() => {
    if (!ready || !focusKey) return;
    const marker = markersRef.current.get(focusKey);
    const map = mapRef.current;
    if (!marker || !map) return;
    map.setView(marker.getLatLng(), Math.max(map.getZoom(), 14), { animate: true });
    marker.openPopup();
  }, [focusKey, focusNonce, ready]);

  return (
    <div className="relative h-full w-full">
      <div ref={boxRef} className="h-full w-full" role="region" aria-label="Command area map" />
      {!ready && !loadError && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground" role="status">Loading map…</div>
      )}
      {loadError && (
        <div className="absolute inset-0 flex items-center justify-center p-4 text-sm text-red-600" role="alert">{loadError}</div>
      )}
    </div>
  );
}
