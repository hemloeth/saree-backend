import { getStore } from "../config/stores.js";
/**
 * ORDER CANCELLATION SERVICE
 * Centralized business logic, eligibility rules, lifecycle transitions,
 * and customer/admin summaries for order cancellation and refunds.
 */

import Order from "../models/orderModal.js";
import AppError from "../utils/AppError.js";
import shiprocket from "./shiprocket.js";
import razorpayInstance from "../config/razorpay.js";
import { toRupees, toPaise, paiseToRupees, formatPaiseAsINR } from "../utils/security.js";
import {
    requestCancellation,
    recordCourierOutcome,
    completeCancellation,
    releaseReservation,
    claimRefundIntent,
    recordRefundInitiation,
    finalizeRefundState,
    adoptGatewayRefund,
    triggerImmediateEmailSweep,
    backoffDate,
    WORKER_ID,
} from "./orderLifecycle.js";
import {
    findPaymentRefunds,
    refundOutcome,
    REFUND_LIST_OUTCOME,
} from "./razorpayProvider.js";

export const CANCELLATION_POLICIES = {
    FULL_REFUND: "full_refund",
};

// Store owner policy: Zero cancellation fees, 100% full refund of remaining captured payment
export const ACTIVE_CANCELLATION_POLICY = CANCELLATION_POLICIES.FULL_REFUND;

/**
 * Calculate refundable amount according to commercial policy.
 * Eligible cancellations carry no cancellation fee.
 * Formula: capturedAmountPaise - successfullyProcessedRefundsPaise.
 */
export function calculateCancellationRefund(order, policy = ACTIVE_CANCELLATION_POLICY) {
    const isPrepaid = order?.payment?.method && order.payment.method !== "cod";
    if (!isPrepaid || order?.payment?.status !== "paid") {
        return {
            refundablePaise: 0,
            feePaise: 0,
            policyApplied: policy,
            isPrepaid: false,
            capturedPaise: 0,
            alreadyRefundedPaise: 0,
        };
    }

    const capturedRaw = order.payment.amountPaid > 0
        ? order.payment.amountPaid
        : Math.round(Number(order.pricing?.total || 0) * 100);

    const capturedPaise = Number.isFinite(capturedRaw) && capturedRaw > 0 ? Math.round(capturedRaw) : 0;
    const refundedRaw = Number(order.payment?.refundedAmount) || 0;
    const alreadyRefundedPaise = Number.isFinite(refundedRaw) && refundedRaw > 0 ? Math.round(refundedRaw) : 0;

    // No cancellation fees or deductions under confirmed business policy
    const feePaise = 0;
    const netRefundablePaise = Math.max(0, capturedPaise - alreadyRefundedPaise);

    return {
        refundablePaise: netRefundablePaise,
        feePaise,
        policyApplied: policy,
        isPrepaid: true,
        capturedPaise,
        alreadyRefundedPaise,
    };
}

/**
 * Centralized eligibility evaluator.
 * Determines whether a customer (or admin) can cancel an order.
 */
export function evaluateCancellationEligibility(order, { isCustomer = true } = {}) {
    if (!order) {
        return { canCancel: false, reasonCode: "not_found", cannotCancelReason: "Order not found." };
    }

    // 1. Terminal states
    if (order.status === "cancelled" || order.cancellation?.status === "completed") {
        return {
            canCancel: false,
            reasonCode: "already_cancelled",
            cannotCancelReason: "This order has already been cancelled.",
        };
    }

    if (order.status === "returned" || order.reservation?.state === "return_restored") {
        return {
            canCancel: false,
            reasonCode: "order_returned",
            cannotCancelReason: "This order has already been returned.",
        };
    }

    if (order.status === "delivered") {
        return {
            canCancel: false,
            reasonCode: "order_delivered",
            cannotCancelReason: "Delivered orders cannot be cancelled. You may request a return if eligible.",
        };
    }

    // 2. Physical dispatch check: Cannot cancel if parcel has already left
    const isDispatchedStatus = ["shipped", "in_transit", "out_for_delivery"].includes(order.status);
    const isDispatchedReservation = ["return_pending", "return_restored"].includes(order.reservation?.state);

    if (isDispatchedStatus || isDispatchedReservation) {
        return {
            canCancel: false,
            reasonCode: "already_dispatched",
            cannotCancelReason: "Cancellation is not available because your order has already been dispatched. You may initiate a return after delivery.",
        };
    }

    // 3. Existing cancellation intent checks
    if (order.cancellation?.status === "requested") {
        if (order.cancellation.courierOutcome === "uncertain") {
            return {
                canCancel: false,
                reasonCode: "confirmation_pending",
                cannotCancelReason: "Cancellation request is currently awaiting courier confirmation.",
            };
        }
        if (order.cancellation.courierOutcome === "failed") {
            return {
                canCancel: false,
                reasonCode: "courier_rejected",
                cannotCancelReason: "Cancellation could not be completed with the courier as the shipment has progressed.",
            };
        }
        return {
            canCancel: false,
            reasonCode: "already_requested",
            cannotCancelReason: "A cancellation request has already been submitted for this order.",
        };
    }

    if (order.fulfillment?.stage === "manual_review" ||
        (!order.shiprocket?.orderId && (order.shiprocket?.shipmentId || order.shiprocket?.awbCode))) {
        return { canCancel: false, reasonCode: "shipment_review", cannotCancelReason: "Shipment details require review before cancellation." };
    }

    // 4. Guest checkout constraints for customer route
    if (isCustomer && order.isGuest) {
        return {
            canCancel: false,
            reasonCode: "guest_order",
            cannotCancelReason: "Guest orders cannot be cancelled online. Please contact customer care with your order details.",
        };
    }

    return {
        canCancel: true,
        reasonCode: "eligible",
        cannotCancelReason: null,
    };
}

/**
 * Build customer-safe cancellation summary.
 */
export function buildCustomerCancellationSummary(order) {
    if (!order) return null;
    const { canCancel, cannotCancelReason, reasonCode } = evaluateCancellationEligibility(order, { isCustomer: true });
    return {
        canCancel,
        cannotCancelReason,
        reasonCode,
        status: order.cancellation?.status || "none",
        requestedAt: order.cancellation?.requestedAt || null,
        resolvedAt: order.cancellation?.resolvedAt || null,
        courierOutcome: order.cancellation?.courierOutcome || null,
        reason: order.cancellation?.reason || null,
    };
}

/**
 * Build customer-safe refund summary.
 * Returns non-null ONLY when an actual refund lifecycle exists
 * (requested, pending, processed, failed, refunded, or paid cancellation).
 * Never returns a fake refund summary for ordinary placed/paid orders.
 */
export function buildCustomerRefundSummary(order) {
    if (!order) return null;
    const isPrepaid = order.payment?.method && order.payment.method !== "cod";
    if (!isPrepaid) {
        return null;
    }

    const hasRefundRecord = Boolean(order.refund?.status || order.refund?.razorpayRefundId);
    const isPaymentRefunded = order.payment?.status === "refunded" || (order.payment?.refundedAmount || 0) > 0;
    const isCancelled = order.status === "cancelled" || order.cancellation?.status === "completed";
    const wasPaid = order.payment?.status === "paid" || (order.payment?.amountPaid || 0) > 0;

    // A normal placed/paid order that is not cancelled and has no refund record is NOT a refund!
    if (!hasRefundRecord && !isPaymentRefunded && !(isCancelled && wasPaid)) {
        return null;
    }

    let status = order.refund?.status || null;
    if (!status) {
        if (order.payment?.status === "refunded") {
            status = "processed";
        } else if (isCancelled && wasPaid) {
            status = "pending";
        }
    }

    if (!status) {
        return null;
    }
    if (status === "processed" && order.refund?.finalized === false && order.payment?.status !== "refunded") status = "pending";

    let amountPaise = 0;
    if (order.refund?.amountPaise !== undefined && order.refund?.amountPaise !== null && order.refund?.amountPaise > 0) {
        amountPaise = Number(order.refund.amountPaise);
    } else if (order.refund?.requestedAmountPaise !== undefined && order.refund?.requestedAmountPaise !== null && order.refund?.requestedAmountPaise > 0) {
        amountPaise = Number(order.refund.requestedAmountPaise);
    } else if (order.payment?.refundedAmount !== undefined && order.payment?.refundedAmount !== null && order.payment?.refundedAmount > 0) {
        amountPaise = Number(order.payment.refundedAmount);
    } else if (isCancelled && wasPaid) {
        amountPaise = Number(order.payment?.amountPaid || toPaise(order.pricing?.total || 0));
    }

    if (!amountPaise || amountPaise <= 0) {
        return null;
    }

    return {
        status, // "requested" | "pending" | "processed" | "failed"
        amountPaise,
        amountRupees: paiseToRupees(amountPaise),
        formattedRupees: formatPaiseAsINR(amountPaise),
        currency: "INR",
        initiatedAt: order.refund?.initiatedAt || null,
        verifiedAt: order.refund?.verifiedAt || null,
        finalized: order.refund?.finalized || false,
        paymentMethod: order.payment?.method || "prepaid",
        notice: status === "processed"
            ? "Refund has been processed by our payment gateway. Bank credit typically reflects in 5-7 business days."
            : status === "failed"
            ? "Refund processing encountered an issue. Our support team is reviewing it."
            : "Refund will be initiated to your original payment method.",
    };
}

function verifyRefund(order, entity, expectedId, amount) {
    getStore(order.storeId);
    if (!entity || typeof entity.id !== "string" || !entity.id || (expectedId && expectedId !== entity.id) ||
        entity.payment_id !== order.payment.razorpayPaymentId || entity.currency !== "INR" ||
        !Number.isSafeInteger(entity.amount) || entity.amount <= 0 || entity.amount !== amount ||
        entity.amount > order.payment.amountPaid - (order.payment.refundedAmount || 0) ||
        (entity.notes?.storeId && entity.notes.storeId !== order.storeId) ||
        (entity.notes?.orderId && entity.notes.orderId !== order.orderId) ||
        !["pending","processed","failed"].includes(refundOutcome(entity))) {
        throw new AppError("Refund details do not match the order. Review required.", 409);
    }
    return { storeId: order.storeId, paymentId: entity.payment_id, refundId: entity.id,
        amountPaise: entity.amount, providerStatus: refundOutcome(entity) };
}

async function reloadRefund(order) {
    const current = await Order.findOne({ _id: order._id, storeId: order.storeId,
        "payment.razorpayPaymentId": order.payment.razorpayPaymentId });
    if (!current) throw new AppError("Order changed during refund.", 409);
    order.refund = current.refund;
    order.payment = current.payment;
    return current.refund;
}

export async function reconcileRefund(order) {
    if (!razorpayInstance || !order.refund?.razorpayRefundId || order.refund.finalized) return;
    const id = order.refund.razorpayRefundId;
    const entity = await razorpayInstance.refunds.fetch(id);
    const proof = verifyRefund(order, entity, id, order.refund.amountPaise);
    await finalizeRefundState(order._id, proof);
    return reloadRefund(order);
}

// Recover a timed-out request by reading the payment. Never pick the newest of
// several unrelated refunds, or treat a provider failure as permission to retry.
export async function adoptOrphanRefund(order) {
    const list = await findPaymentRefunds(razorpayInstance, order.payment.razorpayPaymentId);
    if (list.outcome === REFUND_LIST_OUTCOME.UNKNOWN)
        throw new AppError("Cannot verify prior refunds. Retry verification later.", 503);
    const live = (list.refunds || []).filter(r => r.status !== "failed");
    if (!live.length) return null;
    if (live.length !== 1 || order.refund?.razorpayRefundId)
        throw new AppError("Multiple refund references require review.", 409);
    const entity = live[0];
    const proof = verifyRefund(order, entity, null, order.refund?.requestedAmountPaise || calculateCancellationRefund(order).refundablePaise);
    const saved = await adoptGatewayRefund(order._id, { ...proof, currency: entity.currency,
        gatewayStatus: proof.providerStatus, createdAt: entity.created_at });
    if (!saved) throw new AppError("Refund already being reconciled.", 409);
    return reloadRefund(order);
}

export async function refundPaidOrder(order) {
    getStore(order.storeId);
    if (!razorpayInstance) throw new AppError("Payment gateway unavailable.", 503);
    if (order.refund?.finalized) return order.refund;
    const p = order.payment;
    if (p?.method === "cod" || p?.status !== "paid" || !p.razorpayPaymentId || !p.razorpayOrderId ||
        !Number.isSafeInteger(p.amountPaid) || p.amountPaid <= 0)
        throw new AppError("Only a captured online payment can be refunded.", 400);
    if (order.cancellation?.status === "requested" &&
        !["confirmed","not_needed"].includes(order.cancellation.courierOutcome))
        throw new AppError("Awaiting courier cancellation confirmation.", 409);
    if (order.refund?.razorpayRefundId && order.refund.status !== "failed")
        return reconcileRefund(order);
    const existing = await adoptOrphanRefund(order);
    if (existing) return existing;
    if (order.refund?.status && order.refund.status !== "failed")
        throw new AppError("Refund awaiting verification. No duplicate request sent.", 409);

    const captured = await razorpayInstance.payments.fetch(p.razorpayPaymentId);
    if (captured?.id !== p.razorpayPaymentId || captured.order_id !== p.razorpayOrderId ||
        (captured.notes?.storeId && captured.notes.storeId !== order.storeId) ||
        (captured.notes?.orderId && captured.notes.orderId !== order.orderId) ||
        captured.currency !== "INR" || captured.amount !== p.amountPaid || captured.status !== "captured" ||
        (captured.amount_refunded ?? 0) !== (p.refundedAmount || 0))
        throw new AppError("Payment does not match this order. Review required.", 409);
    const expected = {storeId:order.storeId, paymentId:p.razorpayPaymentId, gatewayOrder:p.razorpayOrderId,
        amount:calculateCancellationRefund(order).refundablePaise};
    const claim = await claimRefundIntent(order._id, { expected });
    if (!claim) throw new AppError("Refund already claimed or payment changed.", 409);

    let entity;
    try {
        entity = await razorpayInstance.payments.refund(expected.paymentId, { amount: claim.refundablePaise,
            notes: { storeId: order.storeId, orderId: order.orderId } });
    } catch {
        throw new AppError("Refund awaiting gateway verification.", 502);
    }
    const proof = verifyRefund(order, entity, null, claim.refundablePaise);
    const recorded = await recordRefundInitiation(order._id, { ...proof, gatewayStatus:proof.providerStatus,
        leaseOwner: claim.order.refund.leaseOwner });
    if (!recorded) return reloadRefund(order);
    if (proof.providerStatus !== "pending") await finalizeRefundState(order._id, proof);
    return reloadRefund(order);
}

/**
 * SHARED CANCELLATION ENGINE
 * Executes cancellation with explicit lifecycle steps:
 * 1. Eligibility validation (atomic)
 * 2. Intent recording
 * 3. Courier cancellation
 * 4. Gated inventory release
 * 5. Conditional online refund
 * 6. Completion or durable hold
 */
export async function processOrderCancellation(orderId, { reason = "Order cancelled", cancelledBy = "customer", actorId = null, storeId } = {}) {
    let order = await Order.findById(orderId);
    if (!order) {
        throw new AppError("Order not found", 404);
    }

    getStore(order.storeId);
    const isCustomer = cancelledBy === "customer";
    if ((storeId && storeId !== order.storeId) || (isCustomer &&
        (!actorId || String(order.user) !== String(actorId) || storeId !== order.storeId)))
        throw new AppError("Order not found", 404);
    const eligibility = evaluateCancellationEligibility(order, { isCustomer });

    if (!eligibility.canCancel) {
        if (eligibility.reasonCode === "already_cancelled") {
            return {
                success: true,
                alreadyCancelled: true,
                finalized: true,
                courierOutcome: order.cancellation?.courierOutcome || "not_needed",
                order,
                message: "Order is already cancelled.",
            };
        }
        if (eligibility.reasonCode === "confirmation_pending") {
            return {
                success: true,
                confirmationPending: true,
                finalized: false,
                courierOutcome: "uncertain",
                order,
                message: eligibility.cannotCancelReason,
            };
        }
        throw new AppError(eligibility.cannotCancelReason || "Order is not eligible for cancellation.", 400);
    }

    // 1. Record cancellation intent atomically
    const formattedReason = reason || `Order cancelled by ${cancelledBy}`;
    const claimed = await requestCancellation(order._id, {
        reason: formattedReason, actor: cancelledBy,
        scope: { storeId: order.storeId, ...(isCustomer ? { user: actorId, isGuest: false } : {}) },
    });
    if (!claimed) throw new AppError("Order changed. Refresh before cancelling.", 409);
    order = claimed;

    // 2. Assess courier status
    let courierOutcome = "not_needed";
    const hasShipment = !!order.shiprocket?.orderId;
    const isFulfillmentActive =
        ["create_uncertain", "needs_reconciliation"].includes(order.fulfillment?.stage) ||
        (order.fulfillment?.lockUntil && new Date(order.fulfillment.lockUntil) > new Date());

    if (hasShipment) {
        const cancelResult = await shiprocket.cancelShiprocketOrder(order.shiprocket.orderId);
        courierOutcome = cancelResult.outcome; // "confirmed" | "failed" | "uncertain"

        if (courierOutcome === "uncertain") {
            await Order.updateOne(
                { _id: order._id },
                {
                    $push: {
                        timeline: {
                            status: "Courier Cancel Uncertain",
                            description: `Shiprocket cancel returned uncertain (${cancelResult.error || cancelResult.message || "Timeout/Network"}). Verification pending.`,
                            date: new Date(),
                        },
                    },
                }
            );
        } else if (courierOutcome === "failed") {
            await Order.updateOne(
                { _id: order._id },
                {
                    $push: {
                        timeline: {
                            status: "Courier Cancel Failed",
                            description: `Shiprocket refused cancellation (${cancelResult.message || cancelResult.error || "Parcel already dispatched"}).`,
                            date: new Date(),
                        },
                    },
                }
            );
        }
    } else if (isFulfillmentActive) {
        courierOutcome = "uncertain";
        await Order.updateOne(
            { _id: order._id },
            {
                $set: { "fulfillment.stage": "needs_reconciliation" },
                $push: {
                    timeline: {
                        status: "Cancellation Pending Reconciliation",
                        description: "Fulfillment creation in progress; courier status uncertain pending reconciliation.",
                        date: new Date(),
                    },
                },
            }
        );
    } else {
        courierOutcome = "not_needed";
    }

    await recordCourierOutcome(order._id, courierOutcome);

    // 3. Inventory release ONLY on verified courier stop or not_needed
    let releasedReservation = false;
    if (courierOutcome === "confirmed" || courierOutcome === "not_needed") {
        const relRes = await releaseReservation(order._id, { reason: "cancelled" });
        releasedReservation = relRes.released;
    }

    // 4. Refund paid prepaid order ONLY on verified clear outcomes
    let refund = null;
    if (order.payment?.status === "paid") {
        if (courierOutcome === "not_needed" || courierOutcome === "confirmed") {
            try {
                const freshOrder = await Order.findById(order._id);
                refund = await refundPaidOrder(freshOrder, formattedReason);
            } catch (rErr) {
                console.error(`[Cancellation] Refund initiation error for ${order.orderId}:`, rErr.message);
                await Order.updateOne(
                    { _id: order._id },
                    {
                        $push: {
                            timeline: {
                                status: "Refund Pending",
                                description: `Order cancelled but refund needs reconciliation (${String(rErr.message).slice(0, 100)}).`,
                                date: new Date(),
                            },
                        },
                    }
                );
            }
        } else {
            await Order.updateOne(
                { _id: order._id },
                {
                    $push: {
                        timeline: {
                            status: "Refund Held",
                            description: "Courier cancellation unconfirmed — refund deferred until parcel stop is verified.",
                            date: new Date(),
                        },
                    },
                }
            );
        }
    }

    // 5. Finalize cancellation ONLY when confirmed or not_needed
    let finalized = false;
    if (courierOutcome === "confirmed" || courierOutcome === "not_needed") {
        finalized = !!(await completeCancellation(order._id));
        if (!finalized) throw new AppError("Cancellation pending inventory reconciliation.", 409);
        triggerImmediateEmailSweep();
    } else {
        // Uncertain or failed courier outcome: retain fulfillment hold
        await Order.updateOne(
            { _id: order._id },
            {
                $set: {
                    "fulfillmentHold.active": true,
                    "fulfillmentHold.reason": `Cancellation unconfirmed (${courierOutcome})`,
                    "cancellation.nextAttemptAt": courierOutcome === "uncertain" ? backoffDate(1) : null,
                    "cancellation.resolvedAt": courierOutcome === "failed" ? new Date() : null,
                },
            }
        );
    }

    const fresh = await Order.findById(order._id);

    return {
        success: true,
        finalized,
        confirmationPending: !finalized && courierOutcome === "uncertain",
        courierOutcome,
        refund,
        releasedReservation,
        order: fresh,
        message: finalized
            ? (refund ? `Order cancelled — refund ${refund.status}` : "Order cancelled successfully.")
            : (courierOutcome === "failed"
                ? "Order cannot be cancelled: parcel is already with the courier or in transit."
                : "Cancellation requested — awaiting courier confirmation."),
    };
}

export default {
    CANCELLATION_POLICIES,
    ACTIVE_CANCELLATION_POLICY,
    calculateCancellationRefund,
    evaluateCancellationEligibility,
    buildCustomerCancellationSummary,
    buildCustomerRefundSummary,
    refundPaidOrder,
    reconcileRefund,
    adoptOrphanRefund,
    processOrderCancellation,
};

