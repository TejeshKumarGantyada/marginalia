import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BookDetail, Place } from "./api";

/** Places mentioned in the book on an OpenStreetMap map. Tap a marker, then "Go to page". */
export default function MapView({
  book,
  places,
  onJump,
  alsoIn,
}: {
  book: BookDetail;
  places: Place[];
  onJump: (chapter: number, seq: number | null) => void;
  alsoIn?: (name: string) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const [picked, setPicked] = useState<Place | null>(null);

  useEffect(() => {
    if (!box.current || map.current) return;
    map.current = L.map(box.current, { zoomControl: true, attributionControl: true }).setView([22, 79], 4);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    // the drawer animates open; re-measure once it has settled
    setTimeout(() => map.current?.invalidateSize(), 250);
    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const g = layer.current;
    if (!m || !g) return;
    g.clearLayers();
    const pts: L.LatLngExpression[] = [];
    for (const p of places) {
      const size = Math.min(14, 7 + (p.mention_count || p.chapters.length) * 0.6);
      const marker = L.circleMarker([p.lat, p.lon], {
        radius: size,
        color: "#ffffff",
        weight: 2,
        fillColor: "#2f6a4f",
        fillOpacity: 0.85,
      })
        .bindTooltip(p.name, { direction: "top", offset: [0, -size] })
        .on("click", () => setPicked(p));
      g.addLayer(marker);
      pts.push([p.lat, p.lon]);
    }
    if (pts.length) {
      // frame where most places are; a far-away outlier (e.g. one foreign city) stays on the map but out of the first view
      const lat = [...places.map((p) => p.lat)].sort((a, b) => a - b)[Math.floor(places.length / 2)];
      const lon = [...places.map((p) => p.lon)].sort((a, b) => a - b)[Math.floor(places.length / 2)];
      const centre = L.latLng(lat, lon);
      const near = pts.filter((p) => centre.distanceTo(p as L.LatLng) < 2_500_000);
      m.fitBounds(L.latLngBounds(near.length >= 2 ? near : pts), { padding: [30, 30], maxZoom: 7 });
    }
    setPicked(null);
  }, [places]);

  const chapterName = (i: number) => {
    const t = book.chapters[i]?.title || "";
    const m = t.match(/^(\d+)\./);
    return m ? `Ch. ${m[1]}` : t;
  };

  return (
    <div className="mapview">
      <div ref={box} className="map-box" />
      {picked ? (
        <div className="place-card">
          <div className="place-head">
            <b>{picked.name}</b>
            <button className="icon-btn" onClick={() => setPicked(null)} aria-label="Close">
              ×
            </button>
          </div>
          <p>{picked.description}</p>
          {alsoIn?.(picked.name)}
          <div className="chips">
            {picked.chapters.map((c) => (
              <em key={c}>{chapterName(c)}</em>
            ))}
          </div>
          <button
            className="btn primary"
            onClick={() => onJump(picked.seq_chapter ?? picked.chapters[0] ?? 0, picked.seq ?? null)}
          >
            Go to {picked.label ? `page ${picked.label}` : "the chapter"} ›
          </button>
        </div>
      ) : (
        <p className="muted small">
          {places.length} places · tap a dot to see why it matters and jump to the page. Bigger dots appear more often.
        </p>
      )}
      <ul className="place-list">
        {places.map((p) => (
          <li key={p.name}>
            <button
              onClick={() => {
                setPicked(p);
                map.current?.flyTo([p.lat, p.lon], Math.max(map.current.getZoom(), 7), { duration: 0.6 });
              }}
            >
              <b>{p.name}</b> <span>{p.description}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
