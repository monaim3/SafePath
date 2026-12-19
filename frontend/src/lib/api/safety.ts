/**
 * Data access for the public safety API.
 * Currently backed by synthetic demo data; each function documents the endpoint it will call.
 */
import { demoArea, demoCityTimeProfile, demoMapCells, demoTopAreas } from "@/lib/safety/demo-data";
import type { AreaDetail, AreaNews, AreaVideo, CellSummary, MapCellsQuery, Period, StreetDay, UploadTicket } from "@/lib/safety/types";
import type { ReportInput } from "@/lib/validation/report";
import { nearestLocal, searchLocal } from "@/lib/places-local";
import { withTimeout } from "./timeout";

/** Django API base, e.g. http://localhost:8000. Unset = demo mode: synthetic data, nothing leaves the browser. */
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "";
export const REPORTS_GO_TO_SERVER = API_URL !== "";

/**
 * Show the "demo data" notice. On while the backend only holds `seed_demo` data;
 * set NEXT_PUBLIC_DEMO_NOTICE=off once real reports are live.
 */
export const USING_DEMO_DATA = process.env.NEXT_PUBLIC_DEMO_NOTICE !== "off";

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API_URL}/api/v1${path}`, { next: { revalidate: 60 }, signal: withTimeout() });
  if (!res.ok) throw new Error(`API ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

/**
 * GET /api/v1/map/street-day?period= — every street-level area's level for each hour and the whole
 * day, in one download. Trips and route checks keep it on the phone, so they work offline after it.
 */
export async function fetchStreetDay(period: Period = "all"): Promise<StreetDay[]> {
  if (!REPORTS_GO_TO_SERVER) {
    const byHour = Array.from({ length: 24 }, (_, hour) => demoMapCells({ hour, res: 10, period }));
    const all = demoMapCells({ hour: "all", res: 10, period });
    return all.map((c) => ({
      h3: c.h3,
      day: c.score,
      hours: byHour.map((cells) => cells.find((x) => x.h3 === c.h3)?.score ?? 0),
    }));
  }
  return (await getJson<{ cells: StreetDay[] }>(`/map/street-day?period=${period}`)).cells;
}

/** GET /api/v1/map/cells?hour=&res=&period= */
export async function fetchMapCells(query: MapCellsQuery): Promise<CellSummary[]> {
  if (!REPORTS_GO_TO_SERVER) return demoMapCells(query);
  const data = await getJson<{ cells: CellSummary[] }>(`/map/cells?res=${query.res}&hour=${query.hour}&period=${query.period ?? "all"}`);
  return data.cells;
}

/** GET /api/v1/map/time-profile?period= — city-wide activity per hour of day (24 values). */
export async function fetchCityTimeProfile(period: Period = "all"): Promise<number[]> {
  if (!REPORTS_GO_TO_SERVER) return demoCityTimeProfile();
  return (await getJson<{ hours: number[] }>(`/map/time-profile?period=${period}`)).hours;
}

/** GET /api/v1/areas/{h3}?period= */
export async function fetchArea(h3: string, period: Period = "all"): Promise<AreaDetail | null> {
  if (!REPORTS_GO_TO_SERVER) return demoArea(h3);
  try {
    return await getJson<AreaDetail>(`/areas/${encodeURIComponent(h3)}?period=${period}`);
  } catch {
    return null;
  }
}

/** GET /api/v1/areas/{h3}/videos — approved footage; empty in demo mode or on any error. */
export async function fetchAreaVideos(h3: string): Promise<AreaVideo[]> {
  if (!REPORTS_GO_TO_SERVER) return [];
  try {
    return (await getJson<{ videos: AreaVideo[] }>(`/areas/${encodeURIComponent(h3)}/videos`)).videos;
  } catch {
    return [];
  }
}

/** GET /api/v1/areas/{h3}/news — published news reports behind this area; empty in demo mode or on error. */
export async function fetchAreaNews(h3: string, period: Period = "all"): Promise<AreaNews[]> {
  if (!REPORTS_GO_TO_SERVER) return [];
  try {
    return (await getJson<{ news: AreaNews[] }>(`/areas/${encodeURIComponent(h3)}/news?period=${period}`)).news;
  } catch {
    return [];
  }
}

/** GET /api/v1/areas?limit= — most active areas */
export async function fetchTopAreas(limit: number): Promise<AreaDetail[]> {
  if (!REPORTS_GO_TO_SERVER) return demoTopAreas(limit);
  try {
    return (await getJson<{ areas: AreaDetail[] }>(`/areas?limit=${limit}`)).areas;
  } catch {
    return []; // home page still renders without the preview card
  }
}

/** Error code from the API: "rate_limited" | "captcha" | "invalid_time" | "invalid" | "network". */
export class ReportError extends Error {
  constructor(
    public code: string,
    /** For "rate_limited": whole minutes until another report is accepted, when the server says. */
    public retryAfterMinutes: number | null = null,
  ) {
    super(code);
  }
}

/**
 * POST /api/v1/reports. With `hasVideo`, the answer carries a signed upload ticket (when the server has video on).
 * The answer's `code` is the tracking code, shown once (the server keeps only a hash of it).
 */
export async function submitReport(
  input: ReportInput,
  extra: {
    deviceId: string;
    turnstileToken?: string;
    hasVideo?: boolean;
    /** Or a link to footage hosted elsewhere (too large to upload); goes straight to review. */
    videoLink?: string;
    /** Exact pin + name, for moderators only. The server keeps it only if it lies in `input.h3`. */
    spot?: { lngLat: [number, number]; label: string } | null;
  },
): Promise<{ id: string; code?: string; upload?: UploadTicket }> {
  if (!REPORTS_GO_TO_SERVER) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { id: `demo-${input.h3}-${Date.now()}` };
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/v1/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...input,
        device_id: extra.deviceId,
        turnstile_token: extra.turnstileToken ?? "",
        has_video: Boolean(extra.hasVideo),
        ...(extra.videoLink && { video_link: extra.videoLink }),
        ...(extra.spot && {
          lat: extra.spot.lngLat[1],
          lng: extra.spot.lngLat[0],
          place_label: extra.spot.label,
        }),
      }),
    });
  } catch {
    throw new ReportError("network");
  }
  if (res.ok) return (await res.json()) as { id: string; code?: string; upload?: UploadTicket };
  const body = (await res.json().catch(() => ({}))) as { error?: string; retry_after?: number };
  const wait = typeof body.retry_after === "number" && body.retry_after > 0 ? Math.ceil(body.retry_after / 60) : null;
  throw new ReportError(body.error ?? (res.status === 429 ? "rate_limited" : "invalid"), wait);
}

/**
 * Uploads the footage straight to Cloudinary (never through our server), then tells the API it's there.
 * XHR rather than fetch: it reports upload progress.
 */
export async function uploadVideo(
  reportId: string,
  ticket: UploadTicket,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  if (file.size > ticket.maxBytes) throw new ReportError("too_large");
  const form = new FormData();
  for (const [k, v] of Object.entries(ticket.fields)) form.append(k, String(v));
  form.append("file", file);

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", ticket.url);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new ReportError("upload")));
    xhr.onerror = () => reject(new ReportError("network"));
    xhr.send(form);
  });

  const res = await fetch(`${API_URL}/api/v1/reports/${encodeURIComponent(reportId)}/video`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: ticket.attachToken }),
  }).catch(() => null);
  if (!res?.ok) throw new ReportError("upload");
}

/** POST /api/v1/knowledge/{id}/confirm — "I've seen this too". */
export async function confirmKnowledge(id: string, deviceId: string): Promise<{ ok: true }> {
  if (!REPORTS_GO_TO_SERVER) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { ok: true };
  }
  const res = await fetch(`${API_URL}/api/v1/knowledge/${encodeURIComponent(id)}/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_id: deviceId }),
  });
  if (!res.ok) throw new ReportError(res.status === 429 ? "rate_limited" : "invalid");
  return { ok: true };
}

export interface PlaceResult {
  id: string;
  name: string;
  context: string;
  center: [lng: number, lat: number];
}

interface PhotonFeature {
  geometry: { coordinates: [number, number] };
  properties: {
    osm_id: number;
    name?: string;
    street?: string;
    district?: string;
    city?: string;
    locality?: string;
    /** ISO country code, e.g. "BD". */
    countrycode?: string;
  };
}

/** Photon is a free demo server that sometimes hangs: don't keep someone waiting on it. */
const PHOTON_TIMEOUT_MS = 6_000;
/** After Photon fails, leave it alone for a while: no 6 s wait on every lookup while it's down. */
const PHOTON_PAUSE_MS = 2 * 60_000;
let photonDownUntil = 0;

/**
 * A short human-readable name for a point, or null: Photon (exact, follows the street line),
 * else the place list on the device (offline, or Photon down).
 */
export async function reversePlace(
  center: [number, number],
  signal?: AbortSignal,
): Promise<{ name: string; context: string } | null> {
  if (Date.now() >= photonDownUntil) {
    try {
      return await reversePhoton(center, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      photonDownUntil = Date.now() + PHOTON_PAUSE_MS;
    }
  }
  const bangla = typeof document !== "undefined" && document.documentElement.lang === "bn";
  return nearestLocal(center, bangla).catch(() => null);
}

async function reversePhoton(
  [lng, lat]: [number, number],
  signal?: AbortSignal,
): Promise<{ name: string; context: string } | null> {
  const url = new URL("https://photon.komoot.io/reverse");
  url.searchParams.set("lon", String(lng));
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("limit", "1");
  const res = await fetch(url, { signal: withTimeout(signal, PHOTON_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Reverse lookup failed (${res.status})`);
  const data = (await res.json()) as { features: PhotonFeature[] };
  const p = data.features[0]?.properties;
  if (!p) return null;
  const name = p.name ?? p.street ?? p.locality ?? p.district;
  if (!name) return null;
  const context = [p.street !== name ? p.street : undefined, p.locality ?? p.district, p.city]
    .filter((v): v is string => Boolean(v) && v !== name)
    .slice(0, 2)
    .join(", ");
  return { name, context };
}

const MAX_RESULTS = 6;

/**
 * Place search: Greater Dhaka's own place list first (on the device, works offline), then Photon
 * for what the list doesn't have (other towns, a shop). Fails only when both do.
 */
export async function searchPlaces(q: string, signal?: AbortSignal): Promise<PlaceResult[]> {
  const found = await searchLocal(q, MAX_RESULTS).catch(() => null);
  const local = found?.places ?? null;
  if (found && found.exact && (found.places.length >= 3 || q.trim().length < 3)) return found.places;
  if (local && Date.now() < photonDownUntil) return local;
  let remote: PlaceResult[];
  try {
    remote = await searchPhoton(q, signal);
  } catch (err) {
    if (!signal?.aborted) photonDownUntil = Date.now() + PHOTON_PAUSE_MS;
    if (local) return local; // the list answered; Photon being down isn't worth an error
    throw err;
  }
  // Photon first when the list only matched part of the query: it may know the whole of it.
  const [first, second] = found?.exact === false ? [remote, local ?? []] : [local ?? [], remote];
  const merged: PlaceResult[] = [];
  for (const r of [...first, ...second]) {
    if (merged.length === MAX_RESULTS) break;
    const dup = merged.some((m) => m.name === r.name && metresApart(m.center, r.center) < 400);
    if (!dup) merged.push(r);
  }
  return merged;
}

function metresApart([lng1, lat1]: [number, number], [lng2, lat2]: [number, number]): number {
  const dy = (lat1 - lat2) * 111_000;
  const dx = (lng1 - lng2) * 111_000 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/**
 * Free OSM geocoder (Photon), limited to Bangladesh. The box around the country also covers parts of
 * India and Myanmar, so results are filtered by country code too.
 */
async function searchPhoton(q: string, signal?: AbortSignal): Promise<PlaceResult[]> {
  const url = new URL("https://photon.komoot.io/api/");
  url.searchParams.set("q", q);
  url.searchParams.set("limit", "12"); // some get dropped below
  url.searchParams.set("bbox", "88.0,20.5,92.7,26.7");
  url.searchParams.set("lat", "23.7808");
  url.searchParams.set("lon", "90.4093");
  const res = await fetch(url, { signal: withTimeout(signal, PHOTON_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Search failed (${res.status})`);
  const data = (await res.json()) as { features: PhotonFeature[] };
  return data.features
    .filter((f) => f.properties.name && (f.properties.countrycode ?? "BD") === "BD")
    .slice(0, MAX_RESULTS)
    .map((f, i) => ({
      id: `p${f.properties.osm_id}-${i}`,
      name: f.properties.name ?? "",
      context: [f.properties.locality ?? f.properties.district, f.properties.city]
        .filter(Boolean)
        .join(", "),
      center: f.geometry.coordinates,
    }));
}
