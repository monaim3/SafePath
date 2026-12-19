/**
 * Place search without an outside service: Greater Dhaka's areas, streets and landmarks from
 * OpenStreetMap, shipped as public/data/places-dhaka.json (rebuild: scripts/build-places.py).
 * Loaded once on first use and kept on the device, so search also works offline.
 * Photon (the free public geocoder) only fills in when nothing here matches: it is a demo server
 * with no uptime promise, and when it was down the whole search went with it.
 */
import { get as idbGet, set as idbSet } from "idb-keyval";

const DATA_URL = "/data/places-dhaka.json";
const SAVED_KEY = "safepath-places-v1";

/** 0 big area, 1 small area, 2 landmark, 3 main road, 4 other street (see build-places.py). */
type Kind = 0 | 1 | 2 | 3 | 4;
interface RawData {
  v: 1;
  ctx: [en: string, bn: string][];
  p: [en: string, bn: string, lng: number, lat: number, kind: Kind, ctx1: number, ctx2: number][];
}

interface Entry {
  en: string;
  bn: string;
  lng: number;
  lat: number;
  kind: Kind;
  ctx: [en: string, bn: string][];
  /** Search words of the name (both scripts) and of its context, normalised. */
  words: string[];
  ctxWords: string[];
  /** Whole name, normalised, for "starts with" and exact matches. */
  full: string[];
  /** Consonant skeletons of the Latin name's words, for spelling variants (Sayedabad / Saydabad). */
  skel: string[];
}

export interface LocalPlace {
  id: string;
  name: string;
  context: string;
  center: [lng: number, lat: number];
}

// ---------- text normalisation ----------

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";

/** Lower case, no accents, Bangla digits as 0-9, nukta letters composed, punctuation as spaces. */
export function normalise(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC")
    .replace(/য়/g, "য়")
    .replace(/ড়/g, "ড়")
    .replace(/ঢ়/g, "ঢ়")
    .replace(/[‌‍]/g, "")
    .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)))
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function words(s: string): string[] {
  const n = normalise(s);
  return n ? n.split(" ") : [];
}

/** "shahbagh" → "sbg", "mohammedpur" → "mmdpr": how a name sounds, give or take the vowels. */
function skeleton(word: string): string {
  if (!/^[a-z0-9]+$/.test(word)) return "";
  return word
    .replace(/ph/g, "f")
    .replace(/([kgtdbcs])h/g, "$1")
    .replace(/z/g, "j")
    .replace(/w/g, "o")
    .replace(/[aeiouh]/g, "")
    .replace(/(.)\1+/g, "$1");
}

const BANGLA = /[ঀ-৿]/;

// ---------- loading ----------

let loading: Promise<Entry[]> | null = null;

function build(raw: RawData): Entry[] {
  return raw.p.map(([en, bn, lng, lat, kind, c1, c2]) => {
    const ctx = [c1, c2].filter((i) => i >= 0).map((i) => raw.ctx[i]);
    const nameWords = [...words(en), ...words(bn)];
    return {
      en,
      bn,
      lng: lng / 1e5,
      lat: lat / 1e5,
      kind,
      ctx,
      words: nameWords,
      ctxWords: ctx.flatMap(([cEn, cBn]) => [...words(cEn), ...words(cBn)]),
      full: [normalise(en), normalise(bn)].filter(Boolean),
      skel: words(en).map(skeleton).filter(Boolean),
    };
  });
}

/** The place list: from the network, or the copy saved on this device when offline. */
export function loadPlaces(): Promise<Entry[]> {
  loading ??= (async () => {
    let raw: RawData | undefined;
    try {
      const res = await fetch(DATA_URL);
      if (!res.ok) throw new Error(String(res.status));
      raw = (await res.json()) as RawData;
      void idbSet(SAVED_KEY, raw).catch(() => undefined);
    } catch (err) {
      raw = await idbGet<RawData>(SAVED_KEY).catch(() => undefined);
      if (!raw) throw err;
    }
    return build(raw);
  })().catch((err) => {
    loading = null; // try again next time
    throw err;
  });
  return loading;
}

// ---------- search ----------

const KIND_WEIGHT: Record<Kind, number> = { 0: 50, 1: 40, 2: 25, 3: 35, 4: 15 };

function pick(en: string, bn: string, bangla: boolean): string {
  return bangla ? bn || en : en || bn;
}

function toPlace(e: Entry, index: number, bangla: boolean): LocalPlace {
  const name = pick(e.en, e.bn, bangla);
  const context = e.ctx
    .map(([cEn, cBn]) => pick(cEn, cBn, bangla))
    .filter((c, i, all) => c && c !== name && all.indexOf(c) === i)
    .join(", ");
  return { id: `l${index}`, name, context, center: [e.lng, e.lat] };
}

function metres(a: Entry, b: Entry): number {
  const dy = (a.lat - b.lat) * 111_000;
  const dx = (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/** How well `e` matches the query (higher is better), or null. Every query word must be found in the name or its area. */
function score(e: Entry, q: string, qWords: string[], qSkel: string[]): number | null {
  let s = KIND_WEIGHT[e.kind];
  if (e.full.includes(q)) s += 100;
  else if (e.full.some((f) => f.startsWith(q))) s += 60;

  let inName = 0;
  for (let i = 0; i < qWords.length; i++) {
    const w = qWords[i];
    if (e.words.some((n) => n.startsWith(w))) {
      inName++;
    } else if (w.length >= 3 && e.full.some((f) => f.includes(w))) {
      inName++;
      s -= 10; // middle of a word: weaker
    } else if (qSkel[i].length >= 2 && e.skel.some((k) => k.startsWith(qSkel[i]))) {
      inName++;
      s -= 20; // spelt differently
    } else if (e.ctxWords.some((n) => n.startsWith(w))) {
      s -= 5; // "road 1 banasree": the area narrows it down
    } else {
      return null;
    }
  }
  if (inName === 0) return null; // the name itself has to match something
  return s - (e.en || e.bn).length * 0.3;
}

function findAll(entries: Entry[], qWords: string[]) {
  const q = qWords.join(" ");
  const qSkel = qWords.map((w) => (w.length >= 3 ? skeleton(w) : ""));
  const hits: { e: Entry; i: number; s: number }[] = [];
  entries.forEach((e, i) => {
    const s = score(e, q, qWords, qSkel);
    if (s !== null) hits.push({ e, i, s });
  });
  return hits;
}

/** `exact`: every word of the query matched (false when some had to be dropped). */
export async function searchLocal(query: string, limit = 6): Promise<{ places: LocalPlace[]; exact: boolean }> {
  const entries = await loadPlaces();
  const q = normalise(query);
  let qWords = q ? q.split(" ") : [];
  if (!qWords.length) return { places: [], exact: true };
  const asked = qWords.length;
  const bangla = BANGLA.test(query);

  // Nothing has every word ("dhanmondi 27": the map calls it Road 16, old 27)? Drop words from the
  // end until something matches, so at least the area comes up.
  let hits = findAll(entries, qWords);
  while (!hits.length && qWords.length > 1) {
    qWords = qWords.slice(0, -1);
    hits = findAll(entries, qWords);
  }
  hits.sort((a, b) => b.s - a.s);

  // The same name twice within 400 m (a station's node and its building, a split street) is one result.
  const picked: typeof hits = [];
  for (const h of hits) {
    const name = pick(h.e.en, h.e.bn, bangla);
    if (picked.some((p) => pick(p.e.en, p.e.bn, bangla) === name && metres(p.e, h.e) < 400)) continue;
    picked.push(h);
    if (picked.length === limit) break;
  }
  return { places: picked.map((h) => toPlace(h.e, h.i, bangla)), exact: qWords.length === asked };
}

/**
 * The street (or else landmark, or else area) near a point, for naming a map pin when Photon
 * can't; null outside the list's area. Rougher than Photon: a street is stored as one point.
 * `bangla` picks the Bangla names where the map has them.
 */
export async function nearestLocal(
  [lng, lat]: [number, number],
  bangla: boolean,
): Promise<{ name: string; context: string } | null> {
  const entries = await loadPlaces();
  const here = { lng, lat } as Entry;
  const reach: [kinds: Kind[], max: number][] = [
    [[3, 4], 120],
    [[2], 80],
    [[1], 900],
    [[0], 2500],
  ];
  for (const [kinds, max] of reach) {
    let bestIndex = -1;
    let bestD = max;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!kinds.includes(e.kind)) continue;
      if (Math.abs(e.lat - lat) > 0.03 || Math.abs(e.lng - lng) > 0.03) continue;
      const d = metres(here, e);
      if (d < bestD) {
        bestIndex = i;
        bestD = d;
      }
    }
    if (bestIndex >= 0) {
      const p = toPlace(entries[bestIndex], bestIndex, bangla);
      return { name: p.name, context: p.context };
    }
  }
  return null;
}
