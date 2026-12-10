import "server-only";
import { createHash } from "crypto";

/**
 * InstaWorld Merchant API v2 client (spec: openapi.yaml at the repo root).
 * Auth is a brand-wide `iw_...` key from the Insta portal → API Access, read
 * from the `INSTA_API_KEY` env var. Every call goes through `instaFetch()`,
 * which normalizes Insta's `{ error: { code, message, request_id } }` shape
 * into a staff-readable message and waits out short `429 Retry-After`s.
 *
 * Booking / linking orders lives in src/lib/insta-booking.ts; the status sync
 * in src/lib/insta-sync.ts.
 */

const BASE = "https://one-be.instaworld.pk/merchant-api/v2";

export interface InstaStatus {
  code: string;
  group?: string;
  label?: string;
}

export interface InstaShipment {
  id: number;
  tracking_number: string | null;
  ref_no: string | null;
  location_id: number;
  status: InstaStatus;
  status_changed_at?: string | null;
  created_at: string;
  updated_at: string;
  courier: { name: string; code?: string | null } | null;
  payment?: { type: "cod" | "paid"; amount: number | null };
  consignee?: { name?: string | null; phone?: string | null; city?: string | null };
  return?: { reason?: string | null };
}

export interface InstaLocation {
  id: number;
  name: string;
  city: string | null;
  is_active: boolean;
}

export interface InstaMe {
  brand: { id: number; name: string };
  credential: {
    label: string;
    type: "brand" | "location";
    bound_location: InstaLocation | null;
    scopes: string[];
  };
  locations: InstaLocation[];
}

export interface CreateShipmentBody {
  location_id: number;
  ref_no: string;
  payment: { type: "cod" | "paid"; amount: number };
  consignee: { first_name: string; last_name?: string; phone: string; email?: string; address: string; city: string };
  items: { title?: string; sku?: string; quantity: number; price?: number; kg: number; product_detail?: string }[];
  remarks?: string;
}

export interface InstaError {
  /** Insta's error code (`city_not_serviceable`, `booking_failed`, …), or `not_configured` / `network` */
  code: string;
  message: string;
  status: number;
}

export type InstaResult<T> =
  | { ok: true; data: T; nextCursor?: string | null }
  | { ok: false; error: InstaError };

/** Errors that mean "Insta looked at this order and won't book it" — the order goes to Booking Failed. */
export const BOOKING_REJECTIONS = [
  "validation_error",
  "city_not_serviceable",
  "courier_unavailable",
  "invalid_phone",
  "booking_failed",
];

export function isInstaConfigured(): boolean {
  return Boolean(process.env.INSTA_API_KEY?.trim());
}

const NOT_CONFIGURED: InstaError = {
  code: "not_configured",
  message: "Insta isn't connected — add INSTA_API_KEY to .env and restart the server.",
  status: 0,
};

function friendly(code: string, message: string): string {
  switch (code) {
    case "invalid_api_key":
      return "Insta rejected the API key — create a v2 key (starts with iw_) in the Insta portal → API Access and put it in INSTA_API_KEY.";
    case "account_inactive":
      return "Insta says this account is inactive — contact Insta support.";
    case "insufficient_scope":
      return "The Insta API key doesn't have permission for this — create a key with shipments:write in the Insta portal.";
    case "rate_limited":
      return "Insta's rate limit was hit — wait a minute and try again.";
    default:
      return message || `Insta error (${code}).`;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function instaFetch<T>(
  path: string,
  opts: {
    method?: "GET" | "POST";
    body?: unknown;
    query?: Record<string, string | number | undefined>;
    idempotencyKey?: string;
  } = {},
): Promise<InstaResult<T>> {
  const key = process.env.INSTA_API_KEY?.trim();
  if (!key) return { ok: false, error: NOT_CONFIGURED };

  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? "GET",
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        cache: "no-store",
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      return { ok: false, error: { code: "network", message: "Couldn't reach Insta — check the connection and try again.", status: 0 } };
    }

    // A short Retry-After (rate limit, or an idempotent create still running) is waited out, twice at most.
    const retryAfter = Number(res.headers.get("Retry-After"));
    if ((res.status === 429 || res.status === 409) && retryAfter > 0 && retryAfter <= 30 && attempt < 2) {
      await sleep(retryAfter * 1000);
      continue;
    }

    const json = (await res.json().catch(() => null)) as
      | { data?: T; meta?: { next_cursor?: string | null }; error?: { code?: string; message?: string } }
      | null;
    if (!res.ok || !json || json.error) {
      const code = json?.error?.code ?? `http_${res.status}`;
      return { ok: false, error: { code, message: friendly(code, json?.error?.message ?? ""), status: res.status } };
    }
    return { ok: true, data: json.data as T, nextCursor: json.meta?.next_cursor };
  }
}

// ---- Account / reference data (cached in-process) ----

let meCache: { at: number; me: InstaMe } | null = null;

export async function getInstaAccount(): Promise<InstaResult<InstaMe>> {
  if (meCache && Date.now() - meCache.at < 10 * 60_000) return { ok: true, data: meCache.me };
  const res = await instaFetch<InstaMe>("/me");
  if (res.ok) meCache = { at: Date.now(), me: res.data };
  return res;
}

/**
 * The pickup location bookings ship from: `INSTA_LOCATION_ID` if set, else the
 * key's bound location, else the account's only active location.
 */
export async function resolveInstaLocation(): Promise<{ id?: number; error?: string }> {
  const fromEnv = Number(process.env.INSTA_LOCATION_ID);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return { id: fromEnv };
  const me = await getInstaAccount();
  if (!me.ok) return { error: me.error.message };
  if (me.data.credential.bound_location) return { id: me.data.credential.bound_location.id };
  const active = me.data.locations.filter((l) => l.is_active);
  if (active.length === 1) return { id: active[0].id };
  if (active.length === 0) return { error: "Insta shows no active pickup location for this account." };
  return {
    error: `Insta has ${active.length} pickup locations — set INSTA_LOCATION_ID in .env to the one to ship from (${active
      .map((l) => `${l.id} = ${l.name}`)
      .join(", ")}).`,
  };
}

let citiesCache: { at: number; byKey: Map<string, string> } | null = null;
const cityKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Insta needs the exact city name from its list — match the order's city ignoring case, spaces and punctuation. */
export async function matchInstaCity(city: string): Promise<{ name?: string; error?: string }> {
  if (!citiesCache || Date.now() - citiesCache.at > 60 * 60_000) {
    const res = await instaFetch<{ name: string }[]>("/cities");
    if (!res.ok) return { error: res.error.message };
    citiesCache = { at: Date.now(), byKey: new Map(res.data.map((c) => [cityKey(c.name), c.name])) };
  }
  const name = citiesCache.byKey.get(cityKey(city));
  return name ? { name } : {};
}

// ---- Shipments ----

/** The live (not cancelled) Insta shipment booked for this order number, if any — newest wins. */
export async function findShipmentByRef(refNo: string): Promise<InstaResult<InstaShipment | null>> {
  const res = await instaFetch<InstaShipment[]>("/shipments", { query: { ref_no: refNo, limit: 20 } });
  if (!res.ok) return res;
  const live = res.data
    .filter((s) => s.tracking_number && s.status?.code !== "CANCELLED")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return { ok: true, data: live[0] ?? null };
}

/**
 * Book with Insta. The Idempotency-Key is the order number plus a hash of the
 * request, so a retried request never books twice, while a re-booking after
 * the address was edited (a different body) isn't refused as a conflict.
 */
export function createShipment(body: CreateShipmentBody): Promise<InstaResult<InstaShipment>> {
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  return instaFetch<InstaShipment>("/shipments", { method: "POST", body, idempotencyKey: `${body.ref_no}:${hash}` });
}

/** Only possible while the parcel is still BOOKED (not picked up). */
export function cancelShipment(trackingNumber: string): Promise<InstaResult<InstaShipment>> {
  return instaFetch<InstaShipment>(`/shipments/${encodeURIComponent(trackingNumber)}/cancel`, { method: "POST" });
}

/** One page of the incremental-sync feed (ascending `updated_at`). */
export function listUpdatedShipments(since: string, cursor?: string): Promise<InstaResult<InstaShipment[]>> {
  return instaFetch<InstaShipment[]>("/shipments", { query: { updated_since: since, limit: 200, cursor } });
}
