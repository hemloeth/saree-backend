import { checkCreation, requireMatch } from "./shipmentIdentity.js";
import { VALID_STORE_IDS, isValidStoreId } from "../config/stores.js";
/**
 * DURABLE CANCELLATION RECOVERY WORKER
 * ---------------------------------------------------------------------------
 * Reconciles unresolved cancellation requests independently of normal fulfillment.
 * Survives process restarts and ensures:
 * - Orders with cancellation.status = "requested" are picked up.
 * - Late-created Shiprocket shipments are detected via findShipmentByOurOrderId
 *   and cancelled without reopening the order.
 * - Confirmed cancellations complete their stock release and refund cleanly.
 * - Definite courier rejections preserve tracking without false stock release.
 * - Exhausted retries transition to manual review with an actionable reason.
 */

import crypto from "crypto";
import Order from "../models/orderModal.js";
import shiprocket from "./shiprocket.js";
import {
    WORKER_ID,
    releaseReservation,
    completeCancellation,
    recordCourierOutcome,
    enqueueShippingEmail,
    backoffDate,
} from "./orderLifecycle.js";
import {
    refundPaidOrder,
} from "./orderCancellation.js";

const CANCELLATION_LEASE_MS = Number(process.env.CANCELLATION_LEASE_MS || 60000);
const configuredAttempts = Number(process.env.CANCELLATION_MAX_ATTEMPTS || 5);
const MAX_CANCELLATION_ATTEMPTS = Number.isSafeInteger(configuredAttempts) && configuredAttempts > 0 ? configuredAttempts : 5;
const eligible = now => ({
    storeId: { $in: VALID_STORE_IDS },
    "cancellation.status": "requested",
    "cancellation.resolvedAt": null,
    "cancellation.manualReview": { $ne: true },
    status: { $nin: ["cancelled","returned","delivered","shipped","out_for_delivery","in_transit"] },
    $and: [
        { $or: [{ "cancellation.nextAttemptAt": null }, { "cancellation.nextAttemptAt": { $lte: now } }] },
        { $or: [{ "cancellation.claimExpiresAt": null }, { "cancellation.claimExpiresAt": { $lt: now } }] },
    ],
});
const allowed = {
    $or: [
        { "cancellation.attempts": { $exists: false } },
        { "cancellation.attempts": { $lt: MAX_CANCELLATION_ATTEMPTS } },
        { "cancellation.retryAuthorized": true },
    ],
};
const paused = {
    "cancellation.manualReview": true,
    "cancellation.retryAuthorized": false,
    "cancellation.claimToken": null,
    "cancellation.claimExpiresAt": null,
    "cancellation.nextAttemptAt": null,
    "fulfillmentHold.active": true,
    "fulfillmentHold.reason": "Cancellation needs manual review before another courier check.",
};

async function retryOrPause(orderId, token, attempts, detail, outcome) {
    const stop = attempts >= MAX_CANCELLATION_ATTEMPTS;
    await releaseCancellationClaim(orderId, token, {
        ...(stop ? paused : { "cancellation.nextAttemptAt": backoffDate(attempts) }),
        "cancellation.lastError": String(detail).slice(0, 300),
    });
    return { outcome: stop ? "manual_review" : outcome, attempts };
}

function makeClaimToken(workerId = WORKER_ID) {
    return `cancel-${workerId}#${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * Atomically claim an order for cancellation reconciliation.
 */
export async function claimCancellation(orderId, claimToken = makeClaimToken(), leaseMs = CANCELLATION_LEASE_MS) {
    const now = new Date();
    return Order.findOneAndUpdate(
        {
            _id: orderId, ...eligible(now), ...allowed,
        },
        {
            $set: {
                "cancellation.retryAuthorized": false,
                "cancellation.claimToken": claimToken,
                "cancellation.claimExpiresAt": new Date(now.getTime() + leaseMs),
            },
            $inc: { "cancellation.attempts": 1 },
        },
        { returnDocument: 'after' }
    );
}

/**
 * Release lease and update retry schedule.
 */
export async function releaseCancellationClaim(orderId, claimToken, update = {}) {
    return Order.updateOne(
        { _id: orderId, "cancellation.claimToken": claimToken },
        {
            $set: {
                "cancellation.claimToken": null,
                "cancellation.claimExpiresAt": null,
                ...update,
            },
        }
    );
}

/**
 * Reconcile a single order's pending cancellation.
 */
export async function reconcileSingleCancellation(orderDoc, claimToken = makeClaimToken()) {
    const orderId = orderDoc._id;
    const attempts = orderDoc.cancellation?.attempts || 1;

    try {
        requireMatch(isValidStoreId(orderDoc.storeId));
        let courierOutcome = orderDoc.cancellation?.courierOutcome || null;
        let srOrderId = orderDoc.shiprocket?.orderId || null;

        // 1. If no Shiprocket order ID, check if a late shipment was created
        if (!srOrderId && !["confirmed","not_needed"].includes(courierOutcome)) {
            const searchRes = await shiprocket.findShipmentByOurOrderId(orderDoc.orderId);

            if (searchRes.outcome === "FOUND") {
                srOrderId = searchRes.shipment.srOrderId;
                checkCreation(orderDoc, srOrderId, searchRes.shipment.shipmentId);
                const saved = await Order.updateOne(
                    { _id: orderId, storeId: orderDoc.storeId, "shiprocket.orderId": null, "cancellation.claimToken": claimToken },
                    {
                        $set: {
                            "shiprocket.orderId": searchRes.shipment.srOrderId,
                            "shiprocket.shipmentId": searchRes.shipment.shipmentId,
                            "shiprocket.status": searchRes.shipment.status,
                            "fulfillment.stage": "sr_created",
                        },
                    }
                );
                requireMatch(saved.matchedCount === 1);
            } else if (searchRes.outcome === "CONFIRMED_ABSENT") {
                courierOutcome = "not_needed";
            } else {
                return retryOrPause(orderId, claimToken, attempts, "Shipment search uncertain", "uncertain");
            }
        }

        // 2. If shipment ID is known and cancellation unconfirmed, cancel via courier
        if (srOrderId && courierOutcome !== "confirmed" && courierOutcome !== "not_needed") {
            const cancelRes = await shiprocket.cancelShiprocketOrder(srOrderId);
            courierOutcome = cancelRes.outcome; // "confirmed" | "failed" | "uncertain"
        }

        await recordCourierOutcome(orderId, courierOutcome);

        // 3. Process confirmed outcome or not_needed
        if (courierOutcome === "confirmed" || courierOutcome === "not_needed") {
            // Inventory release
            await releaseReservation(orderId, { reason: "cancelled" });

            // Refund if paid
            if (orderDoc.payment?.status === "paid") {
                try {
                    const freshOrder = await Order.findById(orderId);
                    await refundPaidOrder(freshOrder, orderDoc.cancellation?.reason || "Order cancelled");
                } catch (rErr) {
                    console.error(`[CancellationWorker] Refund initiation for ${orderDoc.orderId}:`, rErr.message);
                }
            }

            // Finalize order cancellation
            if (!await completeCancellation(orderId)) throw new Error("Inventory reconciliation pending");

            await releaseCancellationClaim(orderId, claimToken, {
                "cancellation.resolvedAt": new Date(),
                "cancellation.nextAttemptAt": null,
                "cancellation.lastError": null,
            });

            return { outcome: "completed", courierOutcome };
        }

        // 4. Definite courier rejection (parcel already in transit / delivered)
        if (courierOutcome === "failed") {
            await releaseCancellationClaim(orderId, claimToken, {
                "cancellation.resolvedAt": new Date(),
                "cancellation.nextAttemptAt": null,
                "cancellation.lastError": "Courier rejected cancellation; parcel is with courier.",
                "fulfillmentHold.active": true,
                "fulfillmentHold.reason": "Cancellation rejected by courier (parcel in transit).",
            });

            return { outcome: "courier_rejected", courierOutcome };
        }

        return retryOrPause(orderId, claimToken, attempts, "Courier cancellation unconfirmed", "uncertain");
    } catch (err) {
        console.error(`[CancellationWorker] Error reconciling ${orderDoc.orderId}:`, err.message);
        return retryOrPause(orderId, claimToken, attempts, err.message || err, "error");
    }
}

/**
 * Background sweep pass for all pending cancellations.
 */
export async function runCancellationSweep(batchLimit = 10) {
    const now = new Date();
    // Recover a crash during the last attempt without contacting the carrier again.
    await Order.updateMany({
        ...eligible(now),
        "cancellation.attempts": { $gte: MAX_CANCELLATION_ATTEMPTS },
        "cancellation.retryAuthorized": { $ne: true },
    }, { $set: paused });
    const candidates = await Order.find({ ...eligible(now), ...allowed })
        .sort({ "cancellation.nextAttemptAt": 1, createdAt: 1 })
        .limit(batchLimit);

    let processed = 0;
    for (const doc of candidates) {
        const claimToken = makeClaimToken();
        const claimed = await claimCancellation(doc._id, claimToken);
        if (!claimed) continue;

        await reconcileSingleCancellation(claimed, claimToken);
        processed++;
    }

    return { processed, found: candidates.length };
}

export default {
    claimCancellation,
    releaseCancellationClaim,
    reconcileSingleCancellation,
    runCancellationSweep,
};

