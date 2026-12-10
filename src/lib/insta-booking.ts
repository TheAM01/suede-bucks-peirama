import "server-only";
import { shopifyQuery, toGid } from "./shopify-client";
import type { OrderBrief } from "./shopify-order-detail";
import {
  BOOKING_REJECTIONS,
  createShipment,
  findShipmentByRef,
  matchInstaCity,
  resolveInstaLocation,
  type CreateShipmentBody,
  type InstaShipment,
} from "./insta";

/**
 * Assign consignment for an Insta order — "link first, book only if missing":
 *
 *   1. Ask Insta whether a live shipment already exists for this order number
 *      (orders are also booked from Insta's own Shopify app / portal). If so,
 *      link it: its tracking number becomes the consignment ID.
 *   2. Otherwise book it now with the order's address, items and COD amount.
 *
 * Three outcomes: `shipment` (linked or booked), `rejected` (Insta looked at
 * the order and won't book it → Booking Failed), or `error` (Insta unreachable,
 * bad key, … → the order stays where it was).
 */

export interface InstaAssignResult {
  shipment?: InstaShipment;
  /** true when an existing Insta shipment was linked rather than booked here */
  linked?: boolean;
  rejected?: string;
  error?: string;
}

/** Weight per item when Shopify has none on the variant — `INSTA_DEFAULT_ITEM_KG`, else 0.5 kg. */
function defaultKg(): number {
  const v = Number(process.env.INSTA_DEFAULT_ITEM_KG);
  return Number.isFinite(v) && v > 0 ? v : 0.5;
}

const TO_KG: Record<string, number> = { GRAMS: 0.001, KILOGRAMS: 1, OUNCES: 0.0283495, POUNDS: 0.453592 };

interface ParcelItem {
  title: string;
  sku: string;
  quantity: number;
  price: number;
  kg: number | null;
}

const ITEMS_FIELDS = `title variantTitle sku currentQuantity
        originalUnitPriceSet { shopMoney { amount } }`;
const WEIGHT_FIELDS = `variant { inventoryItem { measurement { weight { unit value } } } }`;

/**
 * The order's current line items. Weight comes from the variant's inventory
 * item; that field is newer than some Admin API versions, so if the query is
 * refused it's retried without weights (every item then uses the default).
 */
async function readParcelItems(orderId: string): Promise<{ items?: ParcelItem[]; error?: string }> {
  const query = (withWeight: boolean) => `query OrderParcel($id: ID!) {
    order(id: $id) { lineItems(first: 100) { nodes { ${ITEMS_FIELDS} ${withWeight ? WEIGHT_FIELDS : ""} } } }
  }`;
  type Node = {
    title?: string;
    variantTitle?: string | null;
    sku?: string | null;
    currentQuantity?: number;
    originalUnitPriceSet?: { shopMoney?: { amount?: string } };
    variant?: { inventoryItem?: { measurement?: { weight?: { unit?: string; value?: number } | null } } } | null;
  };
  type Data = { order: { lineItems: { nodes: Node[] } } | null };

  let res = await shopifyQuery<Data>(query(true), { id: toGid("Order", orderId) });
  if (!res.ok) res = await shopifyQuery<Data>(query(false), { id: toGid("Order", orderId) });
  if (!res.ok) return { error: res.error };
  const nodes = res.data?.order?.lineItems.nodes ?? [];
  return {
    items: nodes
      .filter((n) => Number(n.currentQuantity) > 0)
      .map((n) => {
        const w = n.variant?.inventoryItem?.measurement?.weight;
        const kg = w && Number(w.value) > 0 && w.unit && TO_KG[w.unit] ? Number(w.value) * TO_KG[w.unit] : null;
        return {
          title: [n.title, n.variantTitle].filter(Boolean).join(" - "),
          sku: n.sku ?? "",
          quantity: Number(n.currentQuantity),
          price: Number(n.originalUnitPriceSet?.shopMoney?.amount) || 0,
          kg,
        };
      }),
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function assignInstaConsignment(orderId: string, order: OrderBrief): Promise<InstaAssignResult> {
  // 1. Already booked with Insta (their Shopify app / portal)? Link it.
  const existing = await findShipmentByRef(order.number);
  if (!existing.ok) return { error: existing.error.message };
  if (existing.data) return { shipment: existing.data, linked: true };

  // 2. Book it. Anything wrong with the order itself is a rejection (Booking Failed).
  const a = order.address;
  if (!a || !a.address1) return { rejected: "The order has no shipping address." };
  if (!a.phone) return { rejected: "The order has no phone number — Insta needs one for the courier." };
  const city = await matchInstaCity(a.city);
  if (city.error) return { error: city.error };
  if (!city.name) {
    return { rejected: `Insta doesn't list "${a.city || "(no city)"}" as a delivery city — fix the city with Modify, then assign again.` };
  }

  const location = await resolveInstaLocation();
  if (!location.id) return { error: location.error };

  const parcel = await readParcelItems(orderId);
  if (!parcel.items) return { error: `Couldn't read the order's items from Shopify: ${parcel.error}` };
  if (parcel.items.length === 0) return { rejected: "The order has no items left to ship." };

  const cod = round2(order.outstanding);
  const firstName = a.firstName || order.customer.split(" ")[0] || "Customer";
  const body: CreateShipmentBody = {
    location_id: location.id,
    ref_no: order.number,
    payment: cod > 0 ? { type: "cod", amount: cod } : { type: "paid", amount: round2(order.total) },
    consignee: {
      first_name: firstName,
      ...(a.lastName ? { last_name: a.lastName } : {}),
      phone: a.phone,
      address: [a.address1, a.address2].filter(Boolean).join(", ").slice(0, 200),
      city: city.name,
    },
    items: parcel.items.map((i) => ({
      title: i.title,
      ...(i.sku ? { sku: i.sku } : {}),
      quantity: i.quantity,
      price: i.price,
      kg: round2(i.kg ?? defaultKg()) || 0.01,
    })),
  };

  const booked = await createShipment(body);
  if (booked.ok) {
    if (!booked.data.tracking_number) return { rejected: "Insta accepted the order but gave no tracking number." };
    return { shipment: booked.data, linked: false };
  }
  if (BOOKING_REJECTIONS.includes(booked.error.code)) return { rejected: booked.error.message };
  return { error: booked.error.message };
}
