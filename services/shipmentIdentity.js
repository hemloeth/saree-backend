import { isValidStoreId } from "../config/stores.js";
import { normalizeTrackingResult } from "./shiprocketTracking.js";

export const validAwb = value => typeof value === "string" && /^[\w-]{1,40}$/.test(value);
export const trackingLink = awb => validAwb(awb) ? "https://shiprocket.co/tracking/" + awb : null;

export function requireMatch(ok) {
    if (!ok) throw Object.assign(new Error("Shipment identity conflict"), { code: "CARRIER_CONFLICT" });
}

function numberId(value) {
    requireMatch(["number","string"].includes(typeof value) && /^\d+$/.test(String(value)) &&
        Number.isSafeInteger(Number(value)) && Number(value) > 0);
    return Number(value);
}

export function checkCreation(order, providerId, shipmentId, sourceId) {
    requireMatch(numberId(providerId) !== numberId(shipmentId));
    if (sourceId != null) requireMatch(String(sourceId).trim() === order.orderId);
    checkAssignment(order, {shiprocketOrderId:providerId, shipmentId});
}

export function checkAssignment(order, detail) {
    const sr = order.shiprocket || {};
    if (detail?.shipmentId != null && sr.shipmentId != null)
        requireMatch(numberId(detail.shipmentId) === Number(sr.shipmentId));
    if (detail?.shiprocketOrderId != null && sr.orderId != null)
        requireMatch(numberId(detail.shiprocketOrderId) === Number(sr.orderId));
    const awb = detail?.awbCode ?? detail?.awb;
    if (awb != null) requireMatch(validAwb(awb) && (!sr.awbCode || awb === sr.awbCode));
}

// Compare all explicit identifiers before normalization merges nested carrier fields.
// Webhook order_id is the merchant reference. Tracking results can echo a provider ID.
export function references(raw, webhook = false) {
    const ids = {};
    function put(key, value) {
        if (value == null || value === "") return;
        requireMatch(["number","string"].includes(typeof value));
        const v = ["shipmentId","shiprocketOrderId"].includes(key) ? numberId(value) : String(value).trim();
        requireMatch(key === "awb" ? validAwb(v) : !!v);
        requireMatch(ids[key] == null || ids[key] === v);
        ids[key] = v;
    }
    function visit(o, depth) {
        if (o == null) return;
        requireMatch(depth < 8 && typeof o === "object");
        if (Array.isArray(o)) {
            requireMatch(o.length <= 1);
            return visit(o[0], depth + 1);
        }
        put("awb", o.awb);
        put("awb", o.awb_code);
        put("shipmentId", o.shipment_id);
        put("shipmentId", o.shipmentId);
        put("shiprocketOrderId", o.sr_order_id);
        put("shiprocketOrderId", o.shiprocketOrderId);
        put("source", o.channel_order_id);
        put("store", o.storeId);
        put("store", o.store_id);
        put(webhook || !/^\d+$/.test(String(o.order_id)) ? "source" : "shiprocketOrderId", o.order_id);
        for (const key of ["data","shipment","shipments","tracking_data","shipment_track"]) visit(o[key], depth + 1);
    }
    visit(raw, 0);
    return ids;
}

export function verifiedTracking(order, raw, webhook = false) {
    requireMatch(isValidStoreId(order.storeId) && raw && (!webhook || !raw.__canonical));
    const ids = references(raw, webhook);
    const sr = order.shiprocket || {};
    checkAssignment(order, ids);
    if (ids.source) requireMatch(ids.source === order.orderId);
    if (ids.store) requireMatch(ids.store === order.storeId);
    if (ids.shiprocketOrderId) requireMatch(ids.shiprocketOrderId === sr.orderId);
    if (ids.shipmentId) requireMatch(ids.shipmentId === sr.shipmentId);
    // Only a known carrier reference can authenticate a new AWB. Local order ID alone is insufficient.
    requireMatch(ids.shipmentId || ids.shiprocketOrderId || (ids.awb && ids.awb === sr.awbCode));
    const n = normalizeTrackingResult(Array.isArray(raw) ? raw[0] : raw);
    requireMatch(n && (n.currentStatus || n.shipmentStatus));
    const awb = ids.awb || sr.awbCode || null;
    return { ...n, awb, shipmentId: ids.shipmentId || null, shiprocketOrderId: ids.shiprocketOrderId || null,
        trackUrl: trackingLink(awb) };
}
