'use client';

import { MapContainer, TileLayer, Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import type { ConsoleWidget, WidgetLiveValue } from '@/store/slices/consoleSlice';

// Fix Leaflet default icon path (webpack asset handling)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
});

interface Props {
  widget: ConsoleWidget;
  liveValue?: WidgetLiveValue;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function MapWidget({ widget, liveValue, isEditMode }: Props) {
  // rawValue should be an object with lat/lng keys
  // Set dataSource.path to the parent object key (e.g. "location")
  const raw = liveValue?.rawValue;
  const lat =
    raw !== null && raw !== undefined && typeof raw === 'object'
      ? (raw as Record<string, unknown>).lat
      : undefined;
  const lng =
    raw !== null && raw !== undefined && typeof raw === 'object'
      ? (raw as Record<string, unknown>).lng
      : undefined;

  const hasPosition =
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    !isNaN(lat) &&
    !isNaN(lng);

  const defaultCenter: [number, number] = [20.5937, 78.9629];
  const center: [number, number] = hasPosition
    ? [lat as number, lng as number]
    : defaultCenter;

  return (
    <div className="w-full h-full relative overflow-hidden rounded-xl">
      {widget.label && (
        <div className="absolute top-2 left-2 z-[400] bg-black/60 backdrop-blur-sm text-[10px] text-white/70 px-2 py-0.5 rounded-full pointer-events-none">
          {widget.label}
        </div>
      )}
      <MapContainer
        key={`${lat}-${lng}`}
        center={center}
        zoom={hasPosition ? 13 : 4}
        style={{ height: '100%', width: '100%' }}
        zoomControl={!isEditMode}
        dragging={!isEditMode}
        scrollWheelZoom={false}
        attributionControl={false}
      >
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution="&copy; OpenStreetMap contributors"
        />
        {hasPosition && (
          <Marker position={[lat as number, lng as number]}>
            <Popup>
              {widget.label || 'Device'}
              <br />
              {(lat as number).toFixed(5)}, {(lng as number).toFixed(5)}
            </Popup>
          </Marker>
        )}
      </MapContainer>
      {!hasPosition && (
        <div className="absolute inset-0 flex items-center justify-center z-[400] pointer-events-none">
          <span className="text-xs text-white/50 bg-black/50 px-3 py-1.5 rounded-full">
            Waiting for GPS data…
          </span>
        </div>
      )}
    </div>
  );
}
