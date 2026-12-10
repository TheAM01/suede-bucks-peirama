import "server-only";
import { getDb, isDbConfigured } from "./db";
import { isInstaConfigured, listUpdatedShipments, type InstaShipment } from "./insta";
import { applyTransition, findInstaParcels, recordInstaStatus } from "./order-ops";

/**
 * Insta status sync — Insta's recommended incremental feed:
 * `GET /shipments?updated_since=<last sync>` paged in ascending `updated_at`.
 *
 * Every Insta order the dashboard knows (matched by tracking number = consignment
 * ID) gets Insta's latest status stored on it. Two statuses also move the order:
 *
 *   DELIVERED               Dispatched                    → Delivered
 *   RTO_RETURNED_TO_SHIPPER Dispatched/Fulfilled/Delivered → Returned
 *
 * Runs at most every SYNC_EVERY_MS, triggered after the Orders / Shipments
 * lists load (see the resources route) or on demand from the Shipments page.
 * State lives in `app_settings` `_id: "insta-sync"`. Requires MongoDB.
 */

const SYNC_EVERY_MS = 10 * 60_000;
/** The first sync looks back this far. */
const FIRST_LOOKBACK_MS = 30 * 86_400_000;
/** At 200 a page, enough for a large backlog without hammering the 30/min list limit. */
const MAX_PAGES = 20;
const STATE_ID = "insta-sync";

export interface InstaSyncState {
  /** the newest Insta `updated_at` already processed — the next run's `updated_since` */
  cursorAt?: string;
  lastRunAt?: string;
  lastError?: string;
  /** what the last run did */
  lastSeen?: number;
  lastMatched?: number;
  lastMoved?: number;
}

async function stateCollection() {
  if (!isDbConfigured()) return null;
  const db = await getDb().catch(() => null);
  return db ? db.collection<InstaSyncState & { _id: string }>("app_settings") : null;
}

export async function readInstaSyncState(): Promise<InstaSyncState> {
  const col = await stateCollection();
  if (!col) return {};
  try {
    const doc = await col.findOne({ _id: STATE_ID });
    if (!doc) return {};
    const { _id, ...state } = doc;
    void _id;
    return state;
  } catch {
    return {};
  }
}

/** The workflow move a new Insta status implies for an order in `opsStatus`, if any. */
function impliedMove(s: InstaShipment, opsStatus: string): { to: string; set: Record<string, unknown>; note: string } | null {
  const at = s.status_changed_at || s.updated_at || new Date().toISOString();
  const by = s.courier?.name ? ` (${s.courier.name})` : "";
  if (s.status?.code === "DELIVERED" && opsStatus === "dispatched") {
    return { to: "delivered", set: { deliveredAt: at }, note: `Delivered — reported by Insta${by}` };
  }
  if (s.status?.code === "RTO_RETURNED_TO_SHIPPER" && ["dispatched", "fulfilled", "delivered"].includes(opsStatus)) {
    const reason = s.return?.reason ? ` — ${s.return.reason}` : "";
    return { to: "returned", set: { returnedAt: at }, note: `Returned to origin — reported by Insta${by}${reason}` };
  }
  return null;
}

let running: Promise<InstaSyncState> | null = null;

/** Pull Insta's status changes. Throttled unless `force`; concurrent calls share one run. Never throws. */
export function syncInstaShipments(opts: { force?: boolean } = {}): Promise<InstaSyncState> {
  if (!running) running = runSync(opts.force ?? false).finally(() => (running = null));
  return running;
}

async function runSync(force: boolean): Promise<InstaSyncState> {
  const col = await stateCollection();
  if (!isInstaConfigured() || !col) return { lastError: !col ? "MongoDB is needed to sync with Insta." : "INSTA_API_KEY isn't set." };
  const prev = await readInstaSyncState();
  if (!force && prev.lastRunAt && Date.now() - Date.parse(prev.lastRunAt) < SYNC_EVERY_MS) return prev;

  const startedAt = new Date().toISOString();
  // Claim the run first, so a second server process doesn't start the same sync.
  await col.updateOne({ _id: STATE_ID }, { $set: { lastRunAt: startedAt } }, { upsert: true }).catch(() => undefined);

  const since = prev.cursorAt ?? new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString();
  let cursorAt = since;
  let seen = 0;
  let matched = 0;
  let moved = 0;
  let lastError: string | undefined;
  let cursor: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await listUpdatedShipments(since, cursor);
    if (!res.ok) {
      lastError = res.error.message;
      break;
    }
    seen += res.data.length;
    const byTracking = new Map(res.data.filter((s) => s.tracking_number).map((s) => [s.tracking_number!, s]));
    const found = byTracking.size ? await findInstaParcels([...byTracking.keys()]) : { docs: [] };
    if (found.error) {
      lastError = found.error;
      break;
    }
    for (const doc of found.docs ?? []) {
      const s = byTracking.get(doc.consignmentId ?? "");
      if (!s) continue;
      matched++;
      await recordInstaStatus(doc._id, {
        instaStatus: s.status?.code,
        instaStatusLabel: s.status?.label,
        instaCourier: s.courier?.name,
        instaUpdatedAt: s.updated_at,
      });
      const m = impliedMove(s, doc.opsStatus);
      if (m) {
        const r = await applyTransition(
          doc._id,
          doc.opsStatus,
          { at: new Date().toISOString(), action: "insta_sync", from: doc.opsStatus, to: m.to, note: m.note },
          { ...m.set, opsStatus: m.to },
        );
        if (!r.error) moved++;
      }
    }
    for (const s of res.data) if (Date.parse(s.updated_at) > Date.parse(cursorAt)) cursorAt = s.updated_at;
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }

  const state: InstaSyncState = {
    // On an error, keep the old cursor: `updated_since` is inclusive and every update is idempotent, so a re-read is harmless.
    cursorAt: lastError ? prev.cursorAt : cursorAt,
    lastRunAt: startedAt,
    lastError,
    lastSeen: seen,
    lastMatched: matched,
    lastMoved: moved,
  };
  const set = Object.fromEntries(Object.entries(state).filter(([, v]) => v !== undefined));
  await col
    .updateOne({ _id: STATE_ID }, { $set: set, ...(lastError ? {} : { $unset: { lastError: "" } }) }, { upsert: true })
    .catch(() => undefined);
  return state;
}
