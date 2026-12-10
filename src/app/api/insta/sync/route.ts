import { NextResponse } from "next/server";
import { apiGuard } from "@/lib/guard";
import { can } from "@/config/permissions";
import { readInstaSyncState, syncInstaShipments } from "@/lib/insta-sync";
import { isInstaConfigured } from "@/lib/insta";

export const dynamic = "force-dynamic";

/** The Insta status sync's last run (Shipments page). */
export async function GET() {
  const g = await apiGuard((u) => can(u, "shipments", "view"));
  if (g.fail) return g.fail;
  return NextResponse.json({ configured: isInstaConfigured(), ...(await readInstaSyncState()) });
}

/** "Sync with Insta" — run the status sync now, ignoring the 10-minute throttle. */
export async function POST() {
  const g = await apiGuard((u) => can(u, "shipments", "manage"));
  if (g.fail) return g.fail;
  if (!isInstaConfigured()) {
    return NextResponse.json({ error: "Insta isn't connected — add INSTA_API_KEY to .env and restart the server." }, { status: 422 });
  }
  const state = await syncInstaShipments({ force: true });
  if (state.lastError) return NextResponse.json({ ...state, error: state.lastError }, { status: 502 });
  return NextResponse.json(state);
}
