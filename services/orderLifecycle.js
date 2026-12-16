import { isValidStoreId, VALID_STORE_IDS } from "../config/stores.js";
import AppError from "../utils/AppError.js";
/**
 * ORDER LIFECYCLE SERVICE — explicit state transitions for five SEPARATE
 * dimensions. Controllers, webhooks, the browser-verification path, admin
 * actions and background reconciliation all share these functions, so an
 * outcome is never decided by a scattered `order.status` string comparison.
 *
 *   1. payment.status       pending → paid → refunded  (| failed)
 *   2. reservation.state    held → release_requested → released
 *                                     → return_pending → return_restored
 *   3. fulfillment.stage    (see fulfillmentWorker — persisted pipeline)
 *   4. cancellation.status  none → requested → completed   (courier outcome
 *                           recorded SEPARATELY: intent ≠ proof)
 *   5. refund.status        requested → pending → processed (| failed/unknown)
 *
 * `order.status` remains only as a DISPLAY summary for the existing UI/emails.
 *
 * INVARIANTS ENFORCED HERE
 *  - A payment lookup failure never means "unpaid" (caller keeps `pending`).
 *  - A paid payment can never be downgraded by a stale expiry worker: expiry
 *    and confirmation COMPETE through conditional updates that require
 *    `payment.status: "pending"` — whichever wins, the other matches nothing.
 *  - Inventory is released at most once: the release marker, the product
 *    increments and the coupon-claim release commit in ONE transaction, and a
 *    failed transaction leaves DURABLE, RETRYABLE work instead of excluding the
 *    order from later cleanup queries.
 *  - Shiprocket/email/network calls never happen inside a retried transaction.
 *  - Stock for a DISPATCHED parcel is only restored by a VERIFIED physical
 *    return, exactly once, without re-opening the original order.
 *  - Delayed/out-of-order events cannot silently reactivate cancelled or
 *    refunded fulfillment (terminal transitions are one-way).
 */
import crypto from "crypto";
import mongoose from "mongoose";
import Order from "../models/orderModal.js";
import Product from "../models/productModal.js";
import Coupon from "../models/couponModal.js";
import EmailJob from "../models/emailJobModel.js";

// Bounded release-refill safety: coupon usedCount never goes below zero.
const clampNonNeg = (n) => Math.max(0, Number(n) || 0);

// A worker id unique to this process — used for DB-backed lease ownership so a
// stale/crashed worker can never clear another worker's lock or advance stages.
export const WORKER_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

/**
 * Run `fn` inside a MongoDB transaction using Mongoose's supported session API.
 *
 * TRANSACTIONS REQUIRE A MongoDB REPLICA SET (or sharded cluster). A standalone
 * mongod cannot start a transaction — `startSession`/`withTransaction` throw
 * "Transaction numbers are only allowed on a replica set member or mongos". We
 * surface that as a real failure; we NEVER silently fall back to non-
 * transactional multi-document writes, because that would let a half-applied
 * release/return corrupt stock or coupon counts. Recovery callers treat a thrown
 * error as "retryable" so the durable work is retried once a replica set is
 * available.
 *
 * `fn(session)` MUST be re-runnable: the driver retries a transaction on
 * TransientTransactionError / UnknownTransactionCommitResult, so `fn` MUST use
 * fresh reads + conditional writes and MUST NOT call Razorpay/Shiprocket/email
 * (external side effects cannot be rolled back and would fire per retry).
 *
 * @param {(session: import('mongoose').ClientSession) => Promise<any>} fn
 * @returns {Promise<any>} whatever `fn` resolves to after a successful commit
 */
export async function withTransaction(fn) {
    if (mongoose.connection.readyState !== 1) {
        throw new Error("MongoDB connection not ready for transaction");
    }
    // Mongoose's own API: startSession() is synchronous and returns a session
    // (NOT a promise); endSession() ends + returns it to the pool. Using
    // `db.client().startSession()` was wrong — `db.client` is not a function and
    // the raw driver's startSession is not promise-based.
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await fn(session);
        }, {
            // Bounded retry so a transient write conflict resolves rather than
            // surfacing every contention blip as a hard failure.
            readConcern: { level: "snapshot" },
            writeConcern: { w: "majority" },
        });
        return result;
    } finally {
        await session.endSession();
    }
}

// ===========================================================================
// 1. PAYMENT STATE
// ===========================================================================

/**
 * ATOMIC capture confirmation. Exactly one caller transitions pending→paid.
 * Browser verification, the webhook and reconciliation all funnel here, so
 * out-of-order / duplicate / concurrent events settle to one outcome.
 *
 * Follow-up fulfillment + email work is persisted in the SAME transaction as
 * the payment flip, so a crash after commit can never strand a paid order that
 * was supposed to ship or notify — the background workers resume from the
 * stored stage.
 *
 * @returns {Object|null} claimed order doc, or null if it was NOT confirmable
 *   (already terminal, cancelled, refunded, or a late capture whose inventory
 *    was already released → durable fulfillment hold, NOT dispatch).
 */
export async function confirmPaymentCaptured(orderId, { paymentId, amountPaise, source }, followUp = { fulfill: true, email: true }) {
    const claimed = await withTransaction(async (session) => {
        // Conditional claim — requires the CURRENT state to still be payable.
        const set = {
            "payment.status": "paid",
            "payment.amountPaid": amountPaise,
            "gatewayInit.nextAttemptAt": null,
            "gatewayInit.claimToken": null,
            "gatewayInit.claimExpiresAt": null,
        };
        if (paymentId) set["payment.razorpayPaymentId"] = paymentId;

        const claimed = await Order.findOneAndUpdate(
            { _id: orderId, "payment.status": { $in: ["pending", "failed"] } },
            { $set: set, $push: { timeline: { status: "Payment Successful", description: `Payment confirmed (${source})`, date: new Date() } } },
            { returnDocument: 'after', session }
        );
        if (!claimed) return null; // another path won, or terminal (paid/refunded)

        // Late capture onto a cancelled order: money is real but fulfillment
        // must NOT resume silently — hold for explicit refund/manual workflow.
        if (claimed.cancellation?.status === "requested" || claimed.status === "cancelled") {
            await Order.updateOne(
                { _id: claimed._id },
                { $set: { "fulfillmentHold.active": true, "fulfillmentHold.reason": "Captured payment on a cancelled order — manual refund review required.", "fulfillmentHold.reallocationOutcome": null } },
                { session }
            );
            return null;
        }

        // Late capture after the reservation already expired/released: set a
        // DURABLE hold, do not dispatch and do not merely log a warning.
        if (claimed.reservation?.state === "released" || claimed.resourcesReleased) {
            await Order.updateOne(
                { _id: claimed._id },
                { $set: { "fulfillmentHold.active": true, "fulfillmentHold.reason": "Payment captured after inventory was released — re-reserve stock or refund via admin workflow." } },
                { session }
            );
            return null;
        }

        // A durable-but-uncommitted release intent (release_requested from an
        // expiry path that had NOT yet restored stock) must be RECLAIMED here:
        // the order is now paid, so its still-held allocation stays live and the
        // release retry is cancelled. Runs in THIS transaction, so it competes
        // atomically with any in-flight releaseReservation.
        if (claimed.reservation?.state === "release_requested") {
            await Order.updateOne(
                { _id: claimed._id },
                { $set: { "reservation.state": "held", "reservation.retryable": false, "reservation.nextAttemptAt": null, "reservation.lastError": null, resourcesReleased: false } },
                { session }
            );
        }

        // Persist follow-up WORK atomically with the payment transition. The
        // response/process does not need to survive — workers resume here.
        const update = {};
        if (followUp.fulfill && (claimed.fulfillment?.stage == null || claimed.fulfillment.stage === "none")) {
            update["fulfillment.stage"] = "ready";
            update["fulfillment.nextAttemptAt"] = new Date();
        }
        if (Object.keys(update).length) {
            await Order.updateOne({ _id: claimed._id }, { $set: update }, { session });
        }
        if (followUp.email) {
            await enqueueEmails(claimed, session);
        }
        return claimed;
    });

    if (claimed && followUp?.email) {
        triggerImmediateEmailSweep();
    }
    return claimed;
}

/**
 * Reservation EXPIRY transition. Competes with confirmation through a
 * conditional update that REQUIRES payment to still be pending — so a payment
 * confirmed concurrently (or earlier) makes this a no-op. Never downgrades a
 * paid order.
 * @returns {boolean} true if this call won the transition to failed.
 */
export async function expirePendingPayment(orderId) {
    const res = await Order.updateOne(
        { _id: orderId, "payment.status": "pending" },
        {
            $set: {
                "payment.status": "failed",
                "gatewayInit.nextAttemptAt": null,
                "gatewayInit.claimToken": null,
                "gatewayInit.claimExpiresAt": null,
            },
            $push: { timeline: { status: "Payment Expired", description: "No captured payment within the reservation window.", date: new Date() } },
        }
    );
    return res.modifiedCount === 1;
}

// ===========================================================================
// 2. INVENTORY RESERVATION STATE
// ===========================================================================

/**
 * Release held inventory + coupon claim for a PRE-DISPATCH order — at most once,
 * atomically, ONLY when the order is genuinely eligible.
 *
 * Only pre-dispatch reservations with verified courier stop/no shipment or
 * expired online payments are released. Recheck these conditions on write.
 * A PAID, NON-CANCELLED order is NEVER released — this closes the race where an
 * expiry worker marked payment `failed`, a late capture flipped it to `paid`, and
 * a separate release then restored stock for an order that must still ship.
 * Capture and release therefore COMPETE on the same authoritative document.
 *
 * A DISPATCHED order (reservation.state "return_pending") is not released here;
 * its stock returns only via confirmPhysicalReturn(). On a real transaction
 * failure the order stays `release_requested` + retryable with backoff so
 * recovery keeps trying — it is never "marked failed and excluded forever".
 * @returns {Object} { released: boolean, retryable: boolean, reason?: string }
 */
async function restoreCouponClaim(order, session) {
    if (!order.pricing?.couponCode || !order.user) return;
    const coupon = await Coupon.findOne({
        code: order.pricing.couponCode, storeId: { $in: [null, order.storeId] }, usedBy: order.user,
    }).session(session);
    if (!coupon) return;
    const idx = coupon.usedBy.findIndex(uid => String(uid) === String(order.user));
    if (idx < 0) return;
    coupon.usedBy.splice(idx, 1);
    coupon.usedCount = clampNonNeg(coupon.usedCount - 1);
    await coupon.save({ session });
}

async function restoreOrderItems(order, session) {
    if (!order.items?.length || order.items.some(item => !item.productId ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1)) {
        throw new AppError("Review missing reservation items before restoring stock.", 409);
    }
    const ops = order.items.map(item => ({ updateOne: {
        filter: { _id: item.productId }, update: { $inc: { stock: item.quantity } },
    } }));
    const result = await Product.bulkWrite(ops, { session });
    if (result.matchedCount !== ops.length) throw new AppError("Inventory item missing. Restoration rolled back.", 409);
}

export async function releaseReservation(orderId, { reason = "order-failed" } = {}) {
    let order;
    try {
        order = await Order.findById(orderId);
    } catch (e) {
        return { released: false, retryable: true, reason: "read_failed" };
    }
    if (!order) return { released: false, retryable: false, reason: "not_found" };

    const state = order.reservation?.state || (order.resourcesReleased ? "released" : "held");
    if (state === "released" || state === "return_restored") {
        return { released: false, retryable: false, reason: "already_released" };
    }
    if (state === "return_pending") {
        // Physically with the courier — wait for a verified return.
        return { released: false, retryable: false, reason: "dispatched_awaiting_return" };
    }

    const isEligible = o => isValidStoreId(o?.storeId) && (
        ["requested", "completed"].includes(o.cancellation?.status)
            ? ["confirmed", "not_needed"].includes(o.cancellation.courierOutcome)
            : o.payment?.method !== "cod" && ["failed", "refunded"].includes(o.payment?.status));
    const eligibleFilter = {
        storeId: order.storeId,
        status: { $nin: ["shipped","in_transit","out_for_delivery","delivered","returned"] },
        $or: [
            { "cancellation.status": { $in: ["none", null] }, "payment.method": { $ne: "cod" },
              "payment.status": { $in: ["failed","refunded"] } },
            { "cancellation.status": { $in: ["requested","completed"] },
              "cancellation.courierOutcome": { $in: ["confirmed","not_needed"] } },
        ],
    };

    // Fast-path eligibility so a queued retry of an unpaid expiry does not even
    // open a transaction once the order has become an active paid fulfillment.
    if (!isEligible(order)) {
        await Order.updateOne(
            { _id: orderId, "reservation.retryable": true },
            { $set: { "reservation.retryable": false, "reservation.nextAttemptAt": null, "reservation.lastError": "release blocked: active paid order retains its allocation" } }
        ).catch(() => {});
        return { released: false, retryable: false, reason: "paid_keep_hold" };
    }

    try {
        const outcome = await withTransaction(async (session) => {
            // Atomic claim that RE-CHECKS eligibility at write time. A capture
            // committed concurrently makes this match nothing (no wrongful release).
            const claimed = await Order.findOneAndUpdate(
                {
                    _id: orderId,
                    "reservation.state": { $in: ["held", "release_requested"] },
                    ...eligibleFilter,
                },
                { $set: { "reservation.state": "release_requested", "reservation.releaseReason": reason, "reservation.retryable": false, resourcesReleased: false } },
                { returnDocument: 'after', session }
            );
            if (!claimed) return { kind: "no_claim" };

            await restoreOrderItems(claimed, session);

            await restoreCouponClaim(claimed, session);

            await Order.updateOne(
                { _id: orderId, "reservation.state": "release_requested" },
                { $set: { "reservation.state": "released", "reservation.releasedAt": new Date(), "reservation.retryable": false, "reservation.nextAttemptAt": null, "reservation.lastError": null, resourcesReleased: true, resourcesReleasedAt: new Date() } },
                { session }
            );
            return { kind: "released" };
        });

        if (outcome?.kind === "released") return { released: true, retryable: false };

        // no_claim: classify WHY after the (aborted) transaction using fresh state.
        const fresh = await Order.findById(orderId).select("storeId payment.method payment.status cancellation.status cancellation.courierOutcome reservation.state reservation.retryable").lean();
        if (fresh?.reservation?.state === "released" || fresh?.reservation?.state === "return_restored") {
            return { released: false, retryable: false, reason: "already_released" };
        }
        if (!isEligible(fresh)) {
            // A capture won the race — keep the hold and stop retrying.
            await Order.updateOne(
                { _id: orderId, "reservation.retryable": true },
                { $set: { "reservation.retryable": false, "reservation.nextAttemptAt": null, "reservation.lastError": "release blocked: active paid order retains its allocation" } }
            ).catch(() => {});
            return { released: false, retryable: false, reason: "paid_keep_hold" };
        }
        return { released: false, retryable: false, reason: "concurrent_release" };
    } catch (err) {
        console.error(`[Lifecycle] releaseReservation transaction failed for ${orderId}:`, err.message);
        // Conditional error recovery: ONLY update if reservation.state is still "held" or "release_requested".
        // NEVER overwrite or downgrade "released", "return_pending", or "return_restored"!
        const recoveryUpdate = await Order.updateOne(
            {
                _id: orderId,
                "reservation.state": { $in: ["held", "release_requested"] },
                ...eligibleFilter,
            },
            {
                $set: {
                    "reservation.state": "release_requested",
                    "reservation.retryable": true,
                    "reservation.lastError": String(err.message || err).slice(0, 400),
                    "reservation.nextAttemptAt": backoffDate(order.reservation?.attempts),
                },
                $inc: { "reservation.attempts": 1 },
            }
        ).catch((uErr) => {
            console.error(`[Lifecycle] releaseReservation retry update failed for ${orderId}:`, uErr.message);
        });

        if (!recoveryUpdate || recoveryUpdate.modifiedCount !== 1) {
            // Conditional update did not match: re-read and classify current business state
            const fresh = await Order.findById(orderId).select("storeId payment.method payment.status cancellation.status cancellation.courierOutcome reservation.state").lean();
            const freshState = fresh?.reservation?.state;
            if (freshState === "released" || freshState === "return_restored") {
                return { released: false, retryable: false, reason: "already_released" };
            }
            if (freshState === "return_pending") {
                return { released: false, retryable: false, reason: "dispatched_awaiting_return" };
            }
            if (!isEligible(fresh)) {
                return { released: false, retryable: false, reason: "paid_keep_hold" };
            }
        }

        return { released: false, retryable: true, reason: "transaction_failed" };
    }
}

/**
 * Mark a reservation DISPATCHED (parcel physically leaving): stock can no longer
 * be auto-released — only a verified return restores it. Called by fulfillment
 * once pickup is confirmed / the courier reports dispatch.
 */
export async function markDispatched(orderId, { session } = {}) {
    const opts = session ? { session } : {};
    const res = await Order.updateOne(
        { _id: orderId, "reservation.state": "held" },
        { $set: { "reservation.state": "return_pending" } },
        opts
    );
    return res.modifiedCount === 1;
}

/**
 * VERIFIED PHYSICAL RETURN restores eligible stock EXACTLY ONCE, without
 * reactivating the original order. Works for previously cancelled/dispatched
 * shipments. This is what the old code wrongly forced by resetting
 * resourcesReleased in memory.
 * @returns {boolean} true if this call performed the one-time restoration.
 */
export async function confirmPhysicalReturn(orderId, { description = "Physical return confirmed", restock = true, condition = "intact", storeId, session: passedSession } = {}) {
    const runInSession = async (session) => {
        const order = await Order.findById(orderId).session(session);
        if (!order) return { success: false, reason: "not_found" };

        if (!isValidStoreId(order.storeId) || (storeId && order.storeId !== storeId))
            throw new AppError("Order store mismatch.", 409);
        if (order.returnInfo?.status === "confirmed" || order.returnInfo?.stockRestored ||
            order.reservation?.state === "return_restored") {
            return { success: true, alreadyConfirmed: true, alreadyRestored: !!order.returnInfo?.stockRestored };
        }
        if (order.reservation?.state !== "return_pending" || order.resourcesReleased ||
            !["shipped","in_transit","out_for_delivery","delivered","cancelled"].includes(order.status))
            throw new AppError("Only a dispatched parcel can be confirmed as returned.", 409);
        if (!["intact","damaged","defective"].includes(condition) || typeof restock !== "boolean")
            throw new AppError("Check the return condition and restock choice.", 400);
        const restore = restock && condition === "intact";
        // The first physical inspection is final, including damaged and no-restock decisions.
        const claimed = await Order.findOneAndUpdate(
            { _id: orderId, storeId: order.storeId, "reservation.state": "return_pending",
              "returnInfo.status": { $ne: "confirmed" }, "returnInfo.stockRestored": { $ne: true } },
            {
                $set: {
                    "returnInfo.status": "confirmed",
                    "returnInfo.confirmedAt": new Date(),
                    status: "returned", "returnInfo.condition": condition, "returnInfo.stockRestored": restore,
                    ...(restore ? { "reservation.state": "return_restored", "reservation.releasedAt": new Date(),
                        resourcesReleased: true, resourcesReleasedAt: new Date() } : { "reservation.state": "returned_no_restock" }),
                },
                $push: { timeline: { status: restore ? "Returned - Stock Restored" : "Returned - No Restock", description, date: new Date() } },
            },
            { returnDocument: 'after', session }
        );
        if (!claimed) throw new AppError("Return changed. Refresh the order.", 409);
        if (!restore) return { success: true, alreadyConfirmed: false, alreadyRestored: false };

        await restoreOrderItems(claimed, session);

        // The coupon claim of THIS order is also handed back once.
        await restoreCouponClaim(claimed, session);
        return { success: true, alreadyRestored: false };
    };

    if (passedSession) {
        return await runInSession(passedSession);
    }
    try {
        return await withTransaction(runInSession);
    } catch (err) {
        console.error(`[Lifecycle] confirmPhysicalReturn failed for ${orderId}:`, err.message);
        throw err;
    }
}

// ===========================================================================
// 3. CANCELLATION STATE (intent ≠ courier proof ≠ refund/restock)
// ===========================================================================

export async function requestCancellation(orderId, { reason = "Order cancelled", scope = {}, actor = "system" } = {}) {
    const claimed = await Order.findOneAndUpdate(
        { _id: orderId, storeId: { $in: VALID_STORE_IDS }, ...scope, "cancellation.status": { $in: ["none", null] },
          status: { $in: ["placed","confirmed","processing"] }, "reservation.state": "held",
          "returnInfo.status": { $ne: "confirmed" } },
        { $set: { "cancellation.status": "requested", "cancellation.requestedAt": new Date(), "cancellation.reason": reason,
            "cancellation.requestedBy": actor, "cancellation.attempts": 1, "cancellation.nextAttemptAt": new Date(Date.now()+90000) }, $push: { timeline: { status: "Cancellation Requested", description: reason, date: new Date() } } },
        { returnDocument: 'after' }
    );
    return claimed; // null → already requested/completed (idempotent)
}

/** Record the courier cancel OUTCOME separately from the intent. */
export async function recordCourierOutcome(orderId, outcome /* confirmed|uncertain|failed|not_needed */) {
    await Order.updateOne(
        { _id: orderId, "cancellation.status": "requested" },
        { $set: { "cancellation.courierOutcome": outcome } }
    );
}

export async function completeCancellation(orderId) {
    return withTransaction(async session => {
        const res = await Order.findOneAndUpdate({
            _id: orderId, storeId: { $in: VALID_STORE_IDS }, "cancellation.status": "requested",
            "cancellation.courierOutcome": { $in: ["confirmed","not_needed"] },
            "reservation.state": { $in: ["released","release_requested"] },
        }, { $set: { "cancellation.status": "completed", "cancellation.resolvedAt": new Date(),
            "cancellation.nextAttemptAt": null, "fulfillmentHold.active": false, status: "cancelled" } }, { returnDocument: "after", session });
        if (res) await enqueueShippingEmail(orderId, "cancelled", {session});
        return res;
    });
}

// ===========================================================================
// 4. REFUND STATE — CLAIMED before any external call, reconciled afterward
// ===========================================================================

/**
 * Atomically CLAIM the intent to refund the still-refundable captured amount.
 * Only one concurrent admin/cancel action wins the lease. Returns the refundable
 * paise + a claim token, or null when not claimable (nothing captured, already
 * fully refunded, or another action holds the lease).
 */
export async function claimRefundIntent(orderId, { leaseOwner = crypto.randomUUID(), leaseMs = 30000, expected } = {}) {
    const order = await Order.findById(orderId);
    if (!order || order.payment?.status !== "paid" || !order.payment.razorpayPaymentId) return null;

    const captured = order.payment.amountPaid > 0 ? order.payment.amountPaid : Math.round(Number(order.pricing.total) * 100);
    const refundable = captured - clampNonNeg(order.payment.refundedAmount);
    if (!isValidStoreId(order.storeId) || order.payment.method === "cod" || !Number.isSafeInteger(refundable) ||
        refundable <= 0 || !expected || expected.storeId !== order.storeId ||
        expected.paymentId !== order.payment.razorpayPaymentId || expected.gatewayOrder !== order.payment.razorpayOrderId ||
        expected.amount !== refundable) return null;

    const now = new Date();
    // An expired lease only permits reconciliation. Initiation needs a new or failed intent.
    const claimed = await Order.findOneAndUpdate(
        {
            _id: orderId,
            "payment.status": "paid",
            storeId: order.storeId, "refund.finalized": { $ne: true },
            "payment.razorpayPaymentId": expected.paymentId, "payment.razorpayOrderId": expected.gatewayOrder,
            "payment.amountPaid": captured, "payment.refundedAmount": order.payment.refundedAmount || 0,
            "refund.status": { $in: [null, "failed"] },
            "refund.razorpayRefundId": order.refund?.razorpayRefundId ?? null,
            $or: [{ "cancellation.status": { $ne: "requested" } },
                { "cancellation.courierOutcome": { $in: ["confirmed","not_needed"] } }],
        },
        {
            $set: {
                "refund.status": "requested",
                "refund.requestedAmountPaise": refundable,
                "refund.leaseOwner": leaseOwner,
                "refund.leaseExpiresAt": new Date(now.getTime() + leaseMs),
                "refund.nextAttemptAt": new Date(now.getTime() + leaseMs),
                "refund.razorpayRefundId": null, "refund.amountPaise": null, "refund.verifiedAt": null,
                "refund.attempts": (order.refund?.attempts || 0) + 1,
            },
        },
        { returnDocument: 'after' }
    );
    if (!claimed) return null;
    return { order: claimed, refundablePaise: refundable };
}

/** Persist the gateway refund id after a SUCCESSFUL initiation call. */
export async function recordRefundInitiation(orderId, { refundId, gatewayStatus, amountPaise, leaseOwner = WORKER_ID }) {
    const set = {
        "refund.razorpayRefundId": refundId,
        "refund.amountPaise": amountPaise,
        "refund.status": gatewayStatus === "processed" ? "processed" : gatewayStatus === "failed" ? "failed" : "pending",
        "refund.initiatedAt": new Date(),
    };
    if (set["refund.status"] === "processed") set["refund.verifiedAt"] = new Date();
    const res = await Order.updateOne(
        { _id: orderId, "refund.leaseOwner": leaseOwner, "refund.status": "requested", "refund.requestedAmountPaise": amountPaise, "refund.razorpayRefundId": null },
        { $set: set, $push: { timeline: { status: "Refund " + set["refund.status"], description: `Refund ${refundId} → ${gatewayStatus}`, date: new Date() } } }
    );
    return res.modifiedCount === 1;
}

/**
 * Move a refund to a gateway-verified state and apply local accounting.
 *
 * The finalization marker, the refunded total, the payment status and the
 * timeline entry commit in ONE transaction — so a crash between "marked
 * finalized" and "money applied" can never strand a processed refund whose
 * totals were lost. Re-checks `finalized !== true` inside the conditional
 * update, so duplicate provider events / reconciliation passes are harmless
 * (exactly-once accounting).
 *
 * @param {Object} opts providerStatus MUST be the gateway-verified status
 *   ("processed" | "failed"). pending/unknown returns false and leaves the row
 *   for periodic reconciliation — it is NEVER treated as final.
 */
export async function finalizeRefundState(orderId, { providerStatus, refundId, paymentId, amountPaise, storeId } = {}) {
    if (!refundId || !paymentId || !isValidStoreId(storeId) || !Number.isSafeInteger(amountPaise) || amountPaise < 1) return false;
    const verification = { _id: orderId, storeId, "payment.razorpayPaymentId": paymentId, "payment.status": "paid",
        "payment.method": { $ne: "cod" }, "refund.razorpayRefundId": refundId, "refund.amountPaise": amountPaise,
        "refund.finalized": { $ne: true } };
    if (providerStatus === "processed") {
        return withTransaction(async (session) => {
            // Read the authoritative refund/payment figures inside the txn.
            const order = await Order.findOne(verification).session(session);
            if (!order) return false;

            const refundAmount = clampNonNeg(order.refund.amountPaise || order.refund.requestedAmountPaise || 0);
            const captured = order.payment.amountPaid > 0 ? order.payment.amountPaid : Math.round(Number(order.pricing.total) * 100);
            const applied = clampNonNeg(order.payment.refundedAmount) + refundAmount;
            if (applied > captured || !Number.isSafeInteger(applied) || !order.payment.amountPaid) return false;

            const set = {
                "refund.status": "processed",
                "refund.verifiedAt": new Date(),
                "refund.finalized": true,
                "refund.leaseOwner": null,
                "refund.leaseExpiresAt": null,
                "payment.refundedAmount": applied,
            };
            if (applied >= captured) set["payment.status"] = "refunded";

            // Conditional re-check of the marker makes this exactly-once even
            // under a concurrent duplicate finalize.
            const res = await Order.updateOne(
                { _id: orderId, "refund.finalized": { $ne: true } },
                {
                    $set: set,
                    $push: { timeline: { status: "Refund Completed", description: `Gateway confirmed refund processed (${order.refund.razorpayRefundId}).`, date: new Date() } },
                },
                { session }
            );
            if (res.modifiedCount === 1 && refundAmount > 0) {
                const refundId = order.refund.razorpayRefundId;
                await EmailJob.updateOne(
                    { dedupeKey: "refund:" + order._id + ":" + refundId },
                    { $setOnInsert: { kind: "refund_processed", order: order._id, refundId,
                        refundAmountPaise: refundAmount, state: "queued", nextAttemptAt: new Date() } },
                    { upsert: true, session }
                );
            }
            return res.modifiedCount === 1;
        });
    }
    if (providerStatus === "failed") {
        // A failed refund is not final accounting — keep the row retryable from
        // admin; only clear OUR lease, never another worker's newer attempt.
        const res = await Order.updateOne(
            verification,
            { $set: { "refund.status": "failed", "refund.leaseOwner": null, "refund.leaseExpiresAt": null }, $push: { timeline: { status: "Refund Failed", description: "Gateway reported the refund failed — retry from admin.", date: new Date() } } }
        );
        return res.modifiedCount === 1;
    }
    return false; // pending/unknown — leave for periodic reconciliation
}

/**
 * Adopt a refund that already exists at the gateway but was lost locally (an
 * initiation that timed out). The gateway status is passed THROUGH to
 * finalization so a processed orphan actually updates the totals — the previous
 * bug called finalizeRefundState with no providerStatus, so nothing ever applied.
 */
export async function adoptGatewayRefund(orderId, { refundId, amountPaise, gatewayStatus, currency, paymentId, createdAt, storeId }) {
    if (!refundId || !paymentId || !isValidStoreId(storeId) || currency !== "INR" ||
        !Number.isSafeInteger(amountPaise) || amountPaise <= 0) return null;
    const set = {
        "refund.razorpayRefundId": refundId,
        "refund.amountPaise": amountPaise,
        "refund.status": gatewayStatus === "processed" ? "processed" : gatewayStatus === "failed" ? "failed" : "pending",
        "refund.initiatedAt": createdAt ? new Date(createdAt * 1000) : new Date(),
        "refund.leaseOwner": null,
        "refund.leaseExpiresAt": null,
    };
    const saved = await Order.updateOne({
        _id: orderId, storeId, "payment.razorpayPaymentId": paymentId,
        "payment.status": "paid", "refund.finalized": { $ne: true },
        "refund.razorpayRefundId": null, "refund.status": { $in: [null,"requested","unknown","pending"] },
    }, { $set: set, $push: { timeline: { status: "Refund Reconciled", description: "Existing gateway refund verified", date: new Date() } } });
    if (!saved.modifiedCount) return null;
    if (gatewayStatus === "processed") await finalizeRefundState(orderId, {
        providerStatus: "processed", refundId, paymentId, storeId, amountPaise,
    });
    return set;
}

// ===========================================================================
// EMAIL OUTBOX — enqueue is part of success transitions, delivery is a worker
// ===========================================================================

/**
 * Fire an immediate background sweep to deliver queued emails without waiting for the cron sweeper.
 * Uses dynamic import and setImmediate to ensure current DB transaction commits first and avoid ESM cycles.
 */
let sweepActive = false;
let requested = false;
export function triggerImmediateEmailSweep() {
    requested = true;
    if (sweepActive) return;
    sweepActive = true;
    setImmediate(async () => {
        try {
            const { runEmailSweep } = await import("./emailWorker.js");
            do {
                requested = false;
                const result = await runEmailSweep(20);
                if (result.processed === 20) requested = true;
            } while (requested);
        } catch (err) {
            console.error("[Email] Immediate email sweep error:", err.message);
        } finally {
            sweepActive = false;
        }
    });
}

export async function enqueueEmails(order, session) {
    const jobs = [
        { dedupeKey: `confirm:${order._id}`, kind: "order_confirmation", order: order._id },
        { dedupeKey: `admin:${order._id}`, kind: "admin_order_notification", order: order._id },
    ];
    for (const job of jobs) {
        await EmailJob.updateOne({ dedupeKey: job.dedupeKey }, { $setOnInsert: job }, { upsert: true, session });
    }
    if (!session) {
        triggerImmediateEmailSweep();
    }
}

/** Queue a shipping/status update email (idempotent per order+status). */
export async function enqueueShippingEmail(orderId, status, { session } = {}) {
    const res = await EmailJob.updateOne(
        { dedupeKey: `ship:${orderId}:${status}` },
        { $setOnInsert: { kind: status === "cancelled" ? "order_cancelled" : "shipping_update", order: orderId, statusParam: status, state: "queued", nextAttemptAt: new Date() } },
        { upsert: true, session }
    );
    if (!session) {
        triggerImmediateEmailSweep();
    }
    return res;
}

/**
 * Enqueue the confirmation + admin notification emails for an already-settled
 * order (COD or zero-payable prepaid) that never flows through
 * confirmPaymentCaptured. Idempotent via the EmailJob dedupeKey.
 */
export async function enqueueOrderEmails(orderId) {
    const order = await Order.findById(orderId);
    if (!order) return false;
    await enqueueEmails(order, null);
    return true;
}

/**
 * Mark a settled (COD / zero-payable) order eligible for the fulfillment worker
 * and enqueue its emails — the durable replacements for the old fire-and-forget
 * pushToShiprocket/sendOrderEmails inline calls. Returns nothing; the worker and
 * sweeper drive the actual pipeline.
 */
export async function scheduleFulfillment(orderId) {
    await Order.updateOne(
        { _id: orderId, $or: [{ "fulfillment.stage": null }, { "fulfillment.stage": "none" }, { "fulfillment.stage": { $exists: false } }] },
        { $set: { "fulfillment.stage": "ready", "fulfillment.nextAttemptAt": new Date() } }
    ).catch(() => {});
    await enqueueOrderEmails(orderId);
}

// exponential-ish backoff, capped (~4h max) — bounded, not a fixed short loop.
function backoffDate(attempts = 0) {
    const steps = [1, 5, 15, 60, 240];
    const minutes = steps[Math.min(attempts, steps.length - 1)];
    return new Date(Date.now() + minutes * 60 * 1000);
}
export { backoffDate };

export default {
    WORKER_ID,
    withTransaction,
    confirmPaymentCaptured,
    expirePendingPayment,
    releaseReservation,
    markDispatched,
    confirmPhysicalReturn,
    requestCancellation,
    recordCourierOutcome,
    completeCancellation,
    claimRefundIntent,
    recordRefundInitiation,
    finalizeRefundState,
    adoptGatewayRefund,
    enqueueShippingEmail,
    enqueueOrderEmails,
    scheduleFulfillment,
    triggerImmediateEmailSweep,
    backoffDate,
};

