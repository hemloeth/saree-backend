import { reportingScope } from "../services/adminReporting.js";
import { references, verifiedTracking, requireMatch, validAwb, trackingLink } from "../services/shipmentIdentity.js";
import { withTransaction } from "../services/orderLifecycle.js";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import Order from "../models/orderModal.js";
import Product from "../models/productModal.js";
import User from "../models/userModal.js";
import Coupon from "../models/couponModal.js";
import WebhookEvent from "../models/webhookEventModel.js";
import EmailJob from "../models/emailJobModel.js";
import shiprocket, { isPickupAlreadyEstablished, parseShiprocketDate } from "../services/shiprocket.js";
import emailService from "../services/emailService.js";
import invoiceService from "../services/invoiceService.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";
import razorpayInstance from "../config/razorpay.js";
import { safeCompare, hashToken, toPaise, toRupees, escapeRegex } from "../utils/security.js";
import { ensureGatewayOrder } from "../services/gatewayOrder.js";
import { settleCartAfterPayment, applyCodCartAndAddress } from "../services/cartSettlement.js";
import { executeOrderTransition } from "../services/orderTransitions.js";
import { ensureDatabaseReady } from "../config/indexReadiness.js";
import { requestStoreId, isValidStoreId } from "../config/stores.js";
import {
    reconcileOrderPayments,
    RZP_OUTCOME,
} from "../services/razorpayProvider.js";
import {
    confirmPaymentCaptured,
    expirePendingPayment,
    releaseReservation,
    confirmPhysicalReturn,
    enqueueShippingEmail,
    enqueueEmails,
    triggerImmediateEmailSweep,
} from "../services/orderLifecycle.js";
import { runFulfillmentForOrder } from "../services/fulfillmentWorker.js";
import {
    evaluateCancellationEligibility,
    buildCustomerCancellationSummary,
    buildCustomerRefundSummary,
    processOrderCancellation,
    refundPaidOrder,
    calculateCancellationRefund,
} from "../services/orderCancellation.js";
import {
    mapShipmentStatus,
    normalizeTrackingResult,
    sanitizeTrackingForPublic,
    resolveTracking,
    STATUS_RANK,
} from "../services/shiprocketTracking.js";
import { z } from "zod";

const MAX_QTY_PER_LINE = 10;

// Window in which a prepaid order may still be paid before the sweeper
// reconciles it against Razorpay and (if genuinely unpaid) releases its hold.
const RESERVATION_WINDOW_MS =
    1000 * 60 * Number(process.env.PAYMENT_RESERVATION_WINDOW_MIN || 30);

const isPlainString = (v) => typeof v === "string" && v.length > 0 && v.length < 500;

// ---------------------------------------------------------------------------
// Collection and critical unique index readiness
// ---------------------------------------------------------------------------
const CHECKOUT_COLLECTION_MODELS = [Order, Product, Coupon, User, WebhookEvent, EmailJob];

async function prepareCollection(model) {
    try {
        await model.createCollection();
    } catch (err) {
        if (err.code !== 48 && err.codeName !== "NamespaceExists") throw err;
    }
    try {
        await model.createIndexes();
    } catch (err) {
        console.warn(
            `[checkout] Index build skipped for "${model.modelName}" ` +
                `(${err.codeName || err.code || "error"}: ${err.message}).`
        );
    }
}

let collectionsReady = null;
function ensureCheckoutCollections() {
    if (!collectionsReady) {
        collectionsReady = ensureDatabaseReady().then((res) => {
            if (!res.isReady) {
                collectionsReady = null;
                throw new AppError(
                    "The store is briefly unavailable while database indexes are being prepared. Please try again.",
                    503
                );
            }
            return res;
        }).catch((err) => {
            collectionsReady = null;
            console.error("[checkout] Collection readiness failed:", err.message);
            throw new AppError(
                "The store is briefly unavailable while it prepares the database. Please try again in a moment.",
                503
            );
        });
    }
    return collectionsReady;
}

// Order payload schema — validated FIRST in createOrder so malformed input is
// rejected before any DB lookup, stock deduction or payment work.
const shippingAddressSchema = z.object({
    firstName: z.string({ error: "First name is required" }).trim().min(1, "First name is required"),
    lastName: z.string().trim().default(""),
    email: z
        .string({ error: "Email is required" })
        .trim()
        .toLowerCase()
        .min(1, "Email is required")
        .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please enter a valid email address"),
    phone: z
        .string({ error: "Phone number is required" })
        .trim()
        .min(1, "Phone number is required")
        .regex(/^[6-9]\d{9}$/, "Please enter a valid 10-digit mobile number"),
    address: z.string({ error: "Address is required" }).trim().min(1, "Address is required"),
    landmark: z.string().trim().optional(),
    city: z.string({ error: "City is required" }).trim().min(1, "City is required"),
    state: z.string({ error: "State is required" }).trim().min(1, "State is required"),
    pincode: z
        .string({ error: "PIN code is required" })
        .trim()
        .min(1, "PIN code is required")
        .regex(/^\d{6}$/, "Please enter a valid 6-digit PIN code"),
});

const createOrderSchema = z.object({
    items: z
        .array(
            z.object({
                productId: z.string({ error: "Invalid product in your cart" }).min(1, "Invalid product in your cart"),
                quantity: z
                    .number({ error: "Invalid item quantity" })
                    .int("Quantity must be a whole number")
                    .min(1, "Quantity must be at least 1")
                    .max(MAX_QTY_PER_LINE, `Maximum ${MAX_QTY_PER_LINE} quantity allowed per item`),
            })
        )
        .min(1, "Order must contain at least one item"),
    shippingAddress: shippingAddressSchema,
    paymentMethod: z.enum(["card", "upi", "wallet", "cod", "prepaid"]).optional().default("cod"),
    couponCode: z.string().trim().optional(),
    // Client-generated retry key for this checkout attempt (uuid-like). Same
    // key + same payload replays the original order instead of creating a
    // second one; same key + different payload is rejected.
    checkoutKey: z.string().trim().regex(/^[A-Za-z0-9_-]{8,64}$/),
    // Guest recovery secret — generated + persisted by the CLIENT before the
    // first request. Its hash is stored as the checkout capability token, so a
    // guest can verify EVEN IF the first HTTP response was lost (the raw value
    // never needs to come back from the server). Bound into the payload hash so
    // it is tied to this specific attempt and cannot be replayed for another.
    checkoutRecoverySecret: z.string().trim().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
});

const checkoutPayloadHash = (normalized) =>
    crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");

// Limit active writes so a burst cannot pin hundreds of concurrent sessions.
// The limit applies only to the local transaction, never external provider IO.
let activeCheckouts = 0;
const queue = [];
function admitCheckout() {
    if (activeCheckouts < 12) {
        activeCheckouts++;
        return Promise.resolve();
    }
    if (queue.length >= 1024) throw new AppError("Checkout busy. Please retry shortly.", 503);
    return new Promise(resolve => queue.push(resolve));
}
function releaseCheckout() {
    if (queue.length) queue.shift()();
    else activeCheckouts--;
}

const createOrder = asyncHandler(async (req, res) => {
    // Resolve verified store context: customer token store binds strictly; guest uses request store
    const verifiedStoreId = requestStoreId(req);

    // Validate the entire payload with Zod FIRST — object shape, required
    // contact/address fields, formats and quantity bounds.
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
        const message = parsed.error.issues.map((issue) => issue.message).join(". ");
        throw new AppError(message || "Please check your details and try again", 400);
    }

    const { shippingAddress, paymentMethod, couponCode, checkoutKey, checkoutRecoverySecret } = parsed.data;
    res.set("Cache-Control", "private, no-store");
    if (!req.user && !checkoutRecoverySecret) throw new AppError("Guest recovery secret required", 400);

    // Gateway readiness is validated BEFORE any reservation is committed, so a
    // misconfigured gateway can never strand orders holding stock.
    if (paymentMethod !== "cod" && !razorpayInstance) {
        throw new AppError("Payment gateway is not configured. Please use Cash on Delivery or contact the store.", 503);
    }

    // Canonical payload used for idempotent-retry comparison. The recovery
    // secret is bound here so a given checkoutKey is locked to ONE attempt's
    // contents AND one ownership secret — a retry of the same attempt carries
    // both unchanged, while a changed cart/address/secret is a NEW attempt.
    const canonical = {
        items: parsed.data.items
            .map((i) => ({ productId: i.productId, quantity: i.quantity }))
            .sort((a, b) => (a.productId < b.productId ? -1 : 1)),
        shippingAddress,
        paymentMethod,
        couponCode: (couponCode || "").toUpperCase(),
        recoverySecret: checkoutRecoverySecret || null,
    };
    const payloadHash = checkoutPayloadHash(canonical);

    // ---- Retry idempotency: same checkoutKey = same attempt --------------
    if (checkoutKey) {
        const existing = await Order.findOne({ checkoutKey });
        if (existing) {
            const sameOwner = req.user
                ? !existing.isGuest && !!existing.user && String(existing.user) === String(req.user._id)
                : existing.isGuest === true && !existing.user && !!existing.payment?.checkoutTokenHash &&
                  safeCompare(hashToken(checkoutRecoverySecret), existing.payment.checkoutTokenHash);
            if (existing.storeId !== verifiedStoreId || !sameOwner) {
                return res.status(409).json({ success: false, code: "CHECKOUT_OWNER_CHANGED", message: "Checkout session changed. Review your cart." });
            }
            if (existing.checkoutPayloadHash !== payloadHash) {
                // A genuine conflicting reuse of the key — the client must start a
                // fresh attempt. Structured code so the frontend only regenerates
                // the key here, NOT on every 409.
                return res.status(409).json({
                    success: false,
                    code: "CHECKOUT_CONFLICT",
                    message: "This checkout attempt was already used with different contents. Start a fresh checkout.",
                });
            }
            // Replay the AUTHORITATIVE outcome of the completed attempt — never a
            // generic error and never a second order. A paid attempt returns the
            // paid order so the frontend can finalize (spec §5).
            if (existing.payment.status === "paid" || existing.payment.status === "refunded") {
                return res.status(201).json({
                    success: true,
                    replayed: true,
                    order: buildCheckoutOrderResponse(existing),
                });
            }
            // A failed/expired attempt must NOT silently create a shadow order for
            // the same key — the frontend starts a fresh checkoutKey instead.
            if (existing.payment.status === "failed") {
                return res.status(409).json({
                    success: false,
                    code: "CHECKOUT_ATTEMPT_FAILED",
                    message: "This checkout attempt was not completed. Please start a fresh checkout.",
                });
            }
            // The DB row is authoritative; the previous attempt's response
            // could have been lost, so re-create the Razorpay order for it if
            // missing — but never a second local order. A captured-but-unlinked
            // payment is reconciled by verify/webhook, never by re-charging.
            if (existing.payment.method !== "cod" && !existing.payment.razorpayOrderId && toPaise(existing.pricing.total) > 0) {
                const gwResult = await ensureGatewayOrder(razorpayInstance, existing);
                if (gwResult.kind === "rejected") {
                    return res.status(409).json({
                        success: false,
                        code: "CHECKOUT_ATTEMPT_FAILED",
                        message: gwResult.message || "Payment gateway rejected the order initialization.",
                    });
                }
                return res.status(201).json({
                    success: true,
                    replayed: true,
                    order: buildCheckoutOrderResponse(gwResult.order),
                });
            }
            return res.status(201).json({
                success: true,
                replayed: true,
                order: buildCheckoutOrderResponse(existing),
            });
        }
    }

    // Backend-owned delivery & COD serviceability check before commitment
    const pinCheck = await shiprocket.checkPincodeServiceability(shippingAddress.pincode, {
        storeId: verifiedStoreId,
        weight: 0.5,
    });
    if (pinCheck.serviceable === false) {
        throw new AppError(`Delivery is currently not available for PIN code ${shippingAddress.pincode}.`, 400);
    }
    if (paymentMethod === "cod" && pinCheck.codAvailable === false) {
        throw new AppError(`Cash on Delivery is not available for PIN code ${shippingAddress.pincode}. Please select an online payment method.`, 400);
    }

    // Aggregate repeated product ids BEFORE stock validation so split lines of
    // the same product cannot bypass the per-product quantity/stock bounds.
    const qtyByProduct = new Map();
    const extraByProduct = new Map(); // keep client image/sku hints per product
    for (const item of req.body.items) {
        const pid = String(item.productId || item.id || "");
        qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + item.quantity);
        if (!extraByProduct.has(pid)) extraByProduct.set(pid, item);
    }
    for (const [pid, qty] of qtyByProduct) {
        if (qty > MAX_QTY_PER_LINE) {
            throw new AppError(`Maximum ${MAX_QTY_PER_LINE} quantity allowed per item`, 400);
        }
    }
    const productIds = [...qtyByProduct.keys()];

    // Fetch products from DB — source of truth for price/name/sku (never trust client prices)
    const dbProducts = await Product.find({ _id: { $in: productIds } })
        .select("price stock name slug mainImage image galleryImages.url sku").lean();
    const priceMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));
    for (const pid of productIds) {
        if (!priceMap.has(pid)) {
            throw new AppError("One or more items in your cart are no longer available. Please review your cart.", 400);
        }
        const dbP = priceMap.get(pid);
        const requestedQty = qtyByProduct.get(pid) || 1;
        if (typeof dbP.stock === 'number' && (dbP.stock < requestedQty || dbP.stock <= 0)) {
            throw new AppError(`"${dbP.name}" is currently out of stock (${dbP.stock} available). Please remove it from your cart.`, 400);
        }
    }

    // Stock check + deduction as an atomic conditional bulk update
    const bulkOptions = productIds.map((pid) => ({
        updateOne: {
            filter: { _id: pid, stock: { $gte: qtyByProduct.get(pid) } },
            update: { $inc: { stock: -qtyByProduct.get(pid) } },
        },
    }));

    await ensureCheckoutCollections();

    await admitCheckout();
    let session;

    let order;
    let orderUserId;
    let checkoutToken;

    try {
        session = await mongoose.startSession();
        session.startTransaction();
        const bulkResult = await Product.bulkWrite(bulkOptions, { session });
        if (bulkResult.modifiedCount !== productIds.length) {
            throw new AppError("One or more items in your cart are out of stock. Please review your cart.", 400);
        }

        // ---- Pricing entirely from DB prices, in INTEGER PAISE ----
        const subtotalPaise = productIds.reduce(
            (sum, pid) => sum + toPaise(priceMap.get(pid).price) * qtyByProduct.get(pid),
            0
        );
        // Temporarily 0 for all orders (Free Shipping) — to restore: subtotalPaise >= toPaise(999) ? 0 : toPaise(199);
        const shippingPaise = 0;

        // Determine User ID:
        // Authenticated checkout: explicitly use verified req.user._id
        // Guest checkout: keep order.user null and isGuest true (no email lookup, no silent account creation)
        const isGuest = !req.user;
        const orderUserId = isGuest ? null : req.user._id;

        // ---- Claim the coupon ATOMICALLY inside this transaction ----
        let discountPaise = 0;
        let appliedCouponCode = "";
        if (couponCode) {
            if (isGuest) {
                throw new AppError("Please log in to apply discount coupons.", 400);
            }
            const cleanCode = couponCode.trim().toUpperCase();

            const coupon = await Coupon.findOne({ code: cleanCode }).session(session);
            if (!coupon || !coupon.isValid(verifiedStoreId)) {
                throw new AppError("Coupon is invalid or has expired.", 400);
            }
            const minPurchasePaise = toPaise(coupon.minPurchase);
            if (subtotalPaise < minPurchasePaise) {
                throw new AppError(`Minimum purchase of ₹${coupon.minPurchase} required for this coupon.`, 400);
            }
            const usedByUser = coupon.usedBy.filter(
                (uid) => uid.toString() === orderUserId.toString()
            ).length;
            if (usedByUser >= coupon.usageLimitPerUser) {
                throw new AppError("You have already used this coupon.", 400);
            }

            const usageLimitBefore = coupon.usageLimit;
            const perUserLimitBefore = coupon.usageLimitPerUser;

            // Atomic claim: only succeeds while global slots remain.
            const claimed = await Coupon.findOneAndUpdate(
                { code: cleanCode, isActive: true, usedCount: { $lt: usageLimitBefore } },
                { $inc: { usedCount: 1 }, $push: { usedBy: orderUserId } },
                { session, returnDocument: 'after' }
            );
            if (!claimed) {
                throw new AppError("Coupon is invalid or has expired.", 400);
            }

            // Post-claim checks against the AUTHORITATIVE claimed doc.
            // (Global: the limit could have been lowered between read and claim.
            //  Per-user: concurrent claims each passed the pre-read above, so
            //  count THIS user's entries in usedBy — never usedBy.length, which
            //  counts every customer and would reject legitimate new users.)
            const userCountAfter = claimed.usedBy.filter(
                (uid) => uid.toString() === orderUserId.toString()
            ).length;
            if (userCountAfter > perUserLimitBefore) {
                throw new AppError("You have already used this coupon.", 400);
            }
            if (claimed.usedCount > claimed.usageLimit) {
                throw new AppError("Coupon is invalid or has expired.", 400);
            }

            discountPaise = toPaise(claimed.calculateDiscount(toRupees(subtotalPaise)));
            appliedCouponCode = cleanCode;
        }

        const totalPaise = Math.max(subtotalPaise + shippingPaise - discountPaise, 0);

        // Guest checkout capability token. When the client supplied a recovery
        // secret we store ONLY its hash and never return the raw value — the
        // client already holds it, so a lost first response is fully recoverable.
        // (Legacy/no-secret callers fall back to a server-generated token that is
        // returned once, exactly as before.)
        const clientProvidedSecret = !!checkoutRecoverySecret;
        const tokenRaw = checkoutRecoverySecret || crypto.randomBytes(24).toString("hex");
        checkoutToken = clientProvidedSecret ? undefined : tokenRaw;

        const cod = paymentMethod === "cod";
        order = new Order({
            storeId: verifiedStoreId,
            user: isGuest ? null : orderUserId,
            isGuest: isGuest,
            checkoutKey,
            checkoutPayloadHash: payloadHash,
            notificationEmail: isGuest ? shippingAddress.email : req.user.email,
            items: productIds.map((pid) => {
                const dbProduct = priceMap.get(pid);
                const extra = extraByProduct.get(pid) || {};
                return {
                    productId: dbProduct._id,
                    name: dbProduct.name,
                    slug: dbProduct.slug || extra.slug || dbProduct.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)+/g, ""),
                    price: dbProduct.price,
                    quantity: qtyByProduct.get(pid),
                    image: extra.image || dbProduct.mainImage || dbProduct.image || (dbProduct.galleryImages && dbProduct.galleryImages[0]?.url) || "",
                    sku: extra.sku || dbProduct.sku || "",
                };
            }),
            shippingAddress: {
                firstName: shippingAddress.firstName,
                lastName: shippingAddress.lastName,
                email: shippingAddress.email,
                phone: shippingAddress.phone,
                address: shippingAddress.address,
                landmark: shippingAddress.landmark || "",
                city: shippingAddress.city,
                state: shippingAddress.state,
                pincode: shippingAddress.pincode,
            },
            payment: {
                method: paymentMethod || "cod",
                // A zero-payable prepaid order (100% coupon) is settled at once —
                // the gateway can never be called with amount 0.
                status: totalPaise === 0 && !cod ? "paid" : cod ? "pending" : "pending",
                checkoutTokenHash: hashToken(tokenRaw),
                amountPaid: totalPaise === 0 && !cod ? 0 : undefined,
                expiresAt: !cod && totalPaise > 0 ? new Date(Date.now() + RESERVATION_WINDOW_MS) : undefined,
            },
            pricing: {
                subtotal: toRupees(subtotalPaise),
                shipping: toRupees(shippingPaise),
                discount: toRupees(discountPaise),
                couponCode: appliedCouponCode,
                total: toRupees(totalPaise),
            },
            codAccounting: cod ? {
                amountDuePaise: totalPaise,
                collectedAtDelivery: false,
                remittanceStatus: "none",
            } : undefined,
            status: "placed",
            timeline: [{ status: "Order Placed", description: "Your order has been placed successfully" }],
        });

        if (totalPaise === 0 && !cod) {
            order.timeline.push({
                status: "Payment Successful",
                description: "Zero-payable order (fully covered by coupon) — no gateway charge required",
            });
        }

        // Order save is PART of the transaction now (collections are pre-ensured).
        // Schedule in the same transaction as the order and notification
        // jobs. A restart between commit and the immediate kick is safe.
        if (cod || totalPaise === 0) {
            order.fulfillment.stage = "ready";
            order.fulfillment.nextAttemptAt = new Date();
        }
        await order.save({ session });

        // COD or zero-payable: enqueue confirmation & admin emails inside session
        if (cod || totalPaise === 0) {
            await enqueueEmails(order, session);
        }

        // COD or zero-payable: settle cart and update address book for authenticated users;
        // for guests, mark cartSettled: true on the order without touching any user account.
        if (cod || totalPaise === 0) {
            await applyCodCartAndAddress(order, shippingAddress, {
                session,
                isAuthenticated: !isGuest && Boolean(req.user),
            });
        }

        await session.commitTransaction();
    } catch (error) {
        if (session?.inTransaction()) await session.abortTransaction();
        if ((error.code === 11000 && error.keyPattern?.checkoutKey) || error.hasErrorLabel?.("TransientTransactionError")) {
            return res.status(409).json({success:false, code:"CHECKOUT_IN_PROGRESS", message:"Checkout pending. Retry with the same attempt."});
        }
        throw error;
    } finally {
        releaseCheckout();
        await session?.endSession();
    }

    // ---- Post-commit ----

    if (order.payment.method !== "cod" && toPaise(order.pricing.total) > 0) {
        const gwResult = await ensureGatewayOrder(razorpayInstance, order);

        if (gwResult.kind === "rejected") {
            // Rejection was already recorded and resources released in gatewayOrder.js
            throw new AppError(gwResult.error?.message || gwResult.message || "Failed to initiate payment. Please try again.", 400);
        }

        if (gwResult.kind === "terminal") {
            return res.status(409).json({
                success: false,
                code: "CHECKOUT_ATTEMPT_FAILED",
                message: gwResult.message || "Order is in a terminal state",
                order: buildCheckoutOrderResponse(gwResult.order, checkoutToken),
            });
        }

        return res.status(201).json({
            success: true,
            order: buildCheckoutOrderResponse(gwResult.order, checkoutToken),
        });
    }

    // Zero-payable prepaid order (100% coupon): already settled at creation with
    // no gateway charge. Schedule the durable fulfillment stage + emails (the
    // worker/outbox own the rest), then respond — the FRONTEND must treat this
    // as a completed paid order and NOT try to open Razorpay (see response).
    if (order.payment.status === "paid") {
        triggerImmediateEmailSweep();
        fulfillPaidOrder(order);
        return res.status(201).json({ success: true, order: buildCheckoutOrderResponse(order, checkoutToken) });
    }

    // COD Flow: schedule the durable pipeline + emails, then kick a low-latency
    // run. Neither blocks the response and both survive a crash via the worker.
    triggerImmediateEmailSweep();
    fulfillPaidOrder(order);

    res.status(201).json({
        success: true,
        order: buildCheckoutOrderResponse(order, checkoutToken),
    });
});

// Response builder shared by first-run and replayed checkout responses. The
// frontend branches on the EXPLICIT contract fields below rather than inferring
// state from the mere presence of razorpayOrderId (fixes the zero-payable bug
// where a settled paid order had no gateway id and looked like a failure).
export function buildCheckoutOrderResponse(order, checkoutToken) {
    const rawTotal = order.pricing?.total;
    const payablePaise = toPaise(rawTotal !== undefined && rawTotal !== null ? rawTotal : 0);
    const cod = order.payment?.method === "cod";
    const zeroPayable = !cod && payablePaise <= 0;

    const resp = {
        orderId: order.orderId,
        _id: order._id,
        status: order.status,
        paymentStatus: order.payment?.status,
        paymentMethod: order.payment?.method,
        total: order.pricing?.total ?? 0,
        payablePaise,
        isZeroPayable: zeroPayable,
        pricing: {
            subtotal: order.pricing?.subtotal ?? 0,
            shipping: order.pricing?.shipping ?? 0,
            discount: order.pricing?.discount ?? 0,
            total: order.pricing?.total ?? 0,
        },
        shippingAddress: order.shippingAddress ? {
            firstName: order.shippingAddress.firstName,
            lastName: order.shippingAddress.lastName,
            email: order.shippingAddress.email,
            phone: order.shippingAddress.phone,
        } : undefined,
        key: process.env.RAZORPAY_KEY_ID, // server is the single source of the publishable key
        checkoutToken: checkoutToken || undefined,
    };

    // EXPLICIT outcome — the frontend branches on this single field instead of
    // inferring state from the presence of razorpayOrderId / payment.method
    // (fixes the zero-payable bug and stops "success just because COD").
    const held = order.fulfillmentHold?.active === true;
    const cancelled = order.cancellation?.status === "completed" || order.status === "cancelled";
    const refunded = order.payment?.status === "refunded";
    const paid = order.payment?.status === "paid";
    const needsGateway =
        !cod && order.payment?.status === "pending" && payablePaise > 0 && !!order.payment?.razorpayOrderId;

    let outcome;
    if (held) outcome = "held_for_review";
    else if (refunded || cancelled) outcome = "rejected_terminal";
    else if (paid || zeroPayable) outcome = "paid_settled";
    else if (cod) outcome = "order_placed_cod";
    else if (needsGateway) outcome = "awaiting_payment";
    else outcome = "pending_recovery"; // prepaid, pending, gateway id not yet linked

    resp.outcome = outcome;
    // ONLY a genuine awaiting_payment order opens the Razorpay popup. A settled
    // paid order (incl. zero-payable) and an accepted COD order never reopen it;
    // a held/rejected/pending_recovery order must NOT be paid again blindly.
    resp.requiresPayment = outcome === "awaiting_payment";
    resp.settled = outcome === "paid_settled" || outcome === "order_placed_cod";

    if (order.payment.razorpayOrderId) {
        resp.razorpayOrderId = order.payment.razorpayOrderId;
        resp.amount = payablePaise;
        resp.currency = "INR";
    }
    return resp;
}

/**
 * Build safe customer order summary for payment verification / checkout completion.
 */
export function buildCustomerOrderSummary(order) {
    if (!order) return null;
    const rawTotal = order.pricing?.total;
    const payablePaise = toPaise(rawTotal !== undefined && rawTotal !== null ? rawTotal : 0);
    const cod = order.payment?.method === "cod";
    const isZeroPayable = !cod && payablePaise <= 0;
    return {
        _id: order._id,
        orderId: order.orderId,
        status: order.status,
        payment: {
            method: order.payment?.method,
            status: order.payment?.status,
            razorpayPaymentId: order.payment?.razorpayPaymentId,
        },
        pricing: {
            subtotal: order.pricing?.subtotal ?? 0,
            shipping: order.pricing?.shipping ?? 0,
            discount: order.pricing?.discount ?? 0,
            total: order.pricing?.total ?? 0,
        },
        shippingAddress: order.shippingAddress ? {
            firstName: order.shippingAddress.firstName,
            lastName: order.shippingAddress.lastName,
            email: order.shippingAddress.email,
            phone: order.shippingAddress.phone,
        } : undefined,
        isZeroPayable,
        createdAt: order.createdAt,
    };
}



// ---------------------------------------------------------------------------
// Payment lifecycle helpers (also used by the reservation sweeper)
// ---------------------------------------------------------------------------

/**
 * Find the order a verification/webhook request refers to and prove the
 * requester owns it. Authenticated users must own the order; guests must
 * present the checkout capability token issued at order creation. An order ID
 * or email alone is NOT sufficient proof.
 */
async function resolveOwnedOrder(orderIdRaw, req, order = null) {
    const found = order || (await Order.findOne({ orderId: String(orderIdRaw).trim().toUpperCase() }));
    if (!found) throw new AppError("Order not found", 404);

    // Cross-store isolation: customers cannot act on orders from another store
    const activeStore = requestStoreId(req);
    if (found.storeId !== activeStore) {
        throw new AppError("Forbidden: this order belongs to another store.", 403);
    }

    if (found.user || req.user) {
        if (req.user && found.user && !found.isGuest && req.user.storeId === activeStore &&
            String(req.user._id) === String(found.user)) return found;
        throw new AppError("Order does not belong to this session.", 403);
    }
    if (found.isGuest !== true) throw new AppError("Order ownership unavailable.", 403);
    const token = req.body && req.body.checkoutToken;
    if (
        isPlainString(token) &&
        found.payment.checkoutTokenHash &&
        safeCompare(hashToken(token.trim()), found.payment.checkoutTokenHash)
    ) {
        return found;
    }
    throw new AppError("Forbidden: you are not authorized to act on this order.", 403);
}

/**
 * Release held inventory + coupon for an order. Delegates to the shared
 * lifecycle transition, which decides eligibility by reservation.state (NOT an
 * order.status allowlist), commits marker+stock+coupon atomically, and keeps
 * durable retryable work if the transaction fails. Pre-dispatch cancels release;
 * dispatched parcels wait for a verified physical return. Kept as a thin wrapper
 * so existing callers (createOrder cleanup, sweeper) keep the same signature.
 * @returns {Promise<boolean>} true only if THIS call released the reservation.
 */
async function releaseOrderResources(order, { reason = "order-failed" } = {}) {
    const id = order && order._id ? order._id : order;
    const res = await releaseReservation(id, { reason });
    return !!(res && res.released);
}

// ---------------------------------------------------------------------------
// Shared fulfillment trigger. Emails are ENQUEUED durably by the payment
// transition (outbox) and the Shiprocket pipeline is a durable staged worker
// claim, so this only kicks a low-latency run. Nothing depends on SMTP or the
// browser inline; the sweeper guarantees completion.
// ---------------------------------------------------------------------------
// Keep immediate fulfillment bounded. The durable job is already scheduled
// before this fast path runs, so overflow and process restarts use the sweeper.
const ready = new Set();
let active = 0;
function pumpFulfillment() {
    while (active < 4 && ready.size) {
        const id = ready.values().next().value;
        ready.delete(id);
        active++;
        runFulfillmentForOrder(id)
            .catch(err => console.error(`[Fulfillment] kick failed for ${id}:`, err.message))
            .finally(() => { active--; pumpFulfillment(); });
    }
}
function fulfillPaidOrder(order) {
    if (ready.size < 2048) ready.add(String(order?._id || order));
    pumpFulfillment();
}

// ---------------------------------------------------------------------------
// POST /api/order/verify-payment — Razorpay verification + safe recovery.
// The browser is NEVER trusted to declare an order failed: dismissal, SDK
// errors, timeouts and network failures only ever delay confirmation. Final
// failure is decided by the reservation sweeper AFTER reconciling with the
// gateway. Every mutation here requires ownership proof (auth or capability
// token) and captured-payment is confirmed AUTHORITATIVELY against Razorpay —
// a valid checkout signature alone is not treated as proof money was captured.
/**
 * Shared reconciliation decision helper for both existing-gateway-ID (step 3)
 * and newly-recovered-gateway (step 4) verification branches.
 *
 * Guarantees:
 * - IN_PROGRESS always returns verification_pending, preserving recovery,
 *   even if local payment window has passed.
 * - UNKNOWN and unexpected outcomes remain unresolved verification_pending.
 * - Only NO_CAPTURED evaluates unpaid eligibility / expiry.
 */
function decidePaymentReconciliationOutcome({
    order,
    rec,
    isExpired,
    payablePaise,
    razorpayOrderId,
}) {
    if (rec.outcome === RZP_OUTCOME.CAPTURED_VALID) {
        return {
            decision: "capture_valid",
            paymentId: rec.payment.id,
            amountPaise: rec.payment.amount,
        };
    }

    if (rec.outcome === RZP_OUTCOME.IN_PROGRESS) {
        return {
            decision: "respond",
            status: "pending",
            outcome: "verification_pending",
            message: "Payment authorized at gateway; capture confirmation pending.",
            orderId: order.orderId,
        };
    }

    if (rec.outcome === RZP_OUTCOME.MISMATCH) {
        return {
            decision: "mismatch_held",
            status: "pending",
            outcome: "held",
            message: "Payment needs manual confirmation — the store has been alerted.",
            reason: `Payment reconciliation mismatch: ${rec.reason}`,
            orderId: order.orderId,
        };
    }

    if (rec.outcome === RZP_OUTCOME.UNKNOWN) {
        return {
            decision: "respond",
            status: "pending",
            outcome: "verification_pending",
            message: "Payment status is being reconciled with the gateway. Please retry in a moment.",
            orderId: order.orderId,
        };
    }

    if (rec.outcome === RZP_OUTCOME.NO_CAPTURED) {
        if (order.status === "cancelled" || order.cancellation?.status === "completed") {
            return {
                decision: "respond",
                status: order.payment?.status || "failed",
                outcome: "terminal",
                message: "This order has been cancelled.",
                orderId: order.orderId,
            };
        }
        if (order.reservation?.state === "released" || order.reservation?.state === "expired" || order.resourcesReleased || isExpired) {
            return {
                decision: "respond",
                status: "failed",
                outcome: "terminal",
                message: "The payment window and inventory reservation for this order have expired.",
                orderId: order.orderId,
            };
        }
        if (order.fulfillmentHold?.active) {
            return {
                decision: "respond",
                status: order.payment?.status,
                outcome: "held",
                message: `Order is on hold for review: ${order.fulfillmentHold.reason || "Review required"}`,
                orderId: order.orderId,
            };
        }

        if (payablePaise <= 0) {
            return {
                decision: "respond",
                status: "paid",
                outcome: "paid",
                orderId: order.orderId,
                amount: 0,
                message: "Order is zero-payable and already settled.",
            };
        }

        return {
            decision: "respond",
            status: "pending",
            outcome: "payable",
            razorpayOrderId,
            amount: payablePaise,
            currency: "INR",
            key: process.env.RAZORPAY_KEY_ID,
            orderId: order.orderId,
            message: "Order is eligible for payment.",
        };
    }

    // Default conservative fallback: any unhandled or unrecognized outcome
    // must remain unresolved verification_pending, never terminal or payable!
    return {
        decision: "respond",
        status: "pending",
        outcome: "verification_pending",
        message: "Payment status is pending reconciliation. Please retry in a moment.",
        orderId: order.orderId,
    };
}

const verifyPayment = asyncHandler(async (req, res) => {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!isPlainString(req.body.orderId)) {
        throw new AppError("Invalid payment verification payload", 400);
    }

    // 1. Ownership / capability — a lost race can never be verified by a third
    // party using the guessable order id alone.
    const order = await resolveOwnedOrder(req.body.orderId, req);

    if (order.payment.method === "cod") {
        throw new AppError("COD orders do not require payment verification.", 400);
    }

    const hasTriple = [razorpay_order_id, razorpay_payment_id, razorpay_signature].some(v => v !== undefined);
    if (hasTriple && (!order.payment.razorpayOrderId ||
        (order.payment.razorpayPaymentId && order.payment.razorpayPaymentId !== razorpay_payment_id))) {
        throw new AppError("Payment reference mismatch", 400);
    }
    if (hasTriple) {
        if (![razorpay_order_id, razorpay_payment_id, razorpay_signature].every(isPlainString)) {
            throw new AppError("Invalid payment verification payload", 400);
        }
        if (order.payment.razorpayOrderId !== razorpay_order_id) {
            console.warn(`[Verify] Order-mismatch attempt on ${order.orderId} from ${req.ip}`);
            throw new AppError("Payment verification failed: order mismatch", 400);
        }
        if (!process.env.RAZORPAY_KEY_SECRET) {
            throw new AppError("Payment gateway is not configured.", 500);
        }
        const generatedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(razorpay_order_id + "|" + razorpay_payment_id)
            .digest("hex");
        if (!safeCompare(generatedSignature, razorpay_signature)) {
            console.warn(`[Verify] Invalid signature attempt on ${order.orderId} from ${req.ip}`);
            throw new AppError("Payment verification failed", 400);
        }
    }

    // 2. Terminal state / idempotent fast path.
    if (order.payment.status === "paid") {
        if (order.fulfillmentHold?.active) {
            return res.status(200).json({
                success: true,
                status: "paid",
                outcome: "held",
                message: `Order is on hold for review: ${order.fulfillmentHold.reason || "Review required"}`,
                orderId: order.orderId,
                order: buildCustomerOrderSummary(order),
            });
        }
        return res.status(200).json({
            success: true,
            status: "paid",
            outcome: "paid",
            message: "Payment already verified",
            orderId: order.orderId,
            order: buildCustomerOrderSummary(order),
        });
    }
    if (order.payment.status === "refunded") {
        return res.status(200).json({
            success: true,
            status: "refunded",
            outcome: "terminal",
            message: "This order was already refunded.",
            orderId: order.orderId,
        });
    }


    // 3. IF THE ORDER ALREADY HAS A RAZORPAY ORDER ID (or a verification triple):
    // Reconcile with Razorpay FIRST before concluding expiry or failure!
    // A payment captured before local expiry must be confirmed (or held if stock was released).
    if (order.payment.razorpayOrderId) {

        const rec = await reconcileOrderPayments(razorpayInstance, order.payment.razorpayOrderId, {
            expectedAmountPaise: toPaise(order.pricing.total),
            expectedCurrency: "INR",
            expectedPaymentId: hasTriple ? razorpay_payment_id : undefined,
        });

        const isExpired = order.payment?.expiresAt && new Date(order.payment.expiresAt).getTime() <= Date.now();
        const payablePaise = toPaise(order.pricing?.total ?? 0);
        const dec = decidePaymentReconciliationOutcome({
            order,
            rec,
            isExpired,
            payablePaise,
            razorpayOrderId: order.payment.razorpayOrderId,
        });

        if (dec.decision === "capture_valid") {
            const claimed = await confirmPaymentCaptured(order._id, {
                paymentId: dec.paymentId,
                amountPaise: dec.amountPaise,
                source: hasTriple ? "browser-verify" : "gateway-recovery",
            });
            if (claimed) {
                if (hasTriple) {
                    await Order.updateOne({ _id: order._id }, { $set: { "payment.razorpaySignature": razorpay_signature } });
                }
                fulfillPaidOrder(claimed);
                settleCartAfterPayment(claimed).catch(() => {});
                return res.status(200).json({
                    success: true,
                    status: "paid",
                    outcome: "paid",
                    message: "Payment verified successfully",
                    orderId: order.orderId,
                    order: buildCustomerOrderSummary(claimed),
                });
            }

            const cur = await Order.findById(order._id);
            if (cur?.fulfillmentHold?.active) {
                return res.status(200).json({
                    success: true,
                    status: cur.payment?.status || "paid",
                    outcome: "held",
                    message: `Order is on hold for review: ${cur.fulfillmentHold.reason || "Review required"}`,
                    orderId: order.orderId,
                    order: buildCustomerOrderSummary(cur),
                });
            }
            const st = cur?.payment?.status;
            return res.status(200).json({
                success: true,
                status: st === "paid" ? "paid" : "pending",
                outcome: st === "paid" ? "paid" : "verification_pending",
                message: st === "paid" ? "Payment verified successfully" : "Payment is being confirmed. This page can be safely reloaded in a moment.",
                orderId: order.orderId,
                order: buildCustomerOrderSummary(cur || order),
            });
        }

        if (dec.decision === "mismatch_held") {
            await Order.updateOne(
                { _id: order._id },
                { $set: { "fulfillmentHold.active": true, "fulfillmentHold.reason": dec.reason } }
            ).catch(() => {});
            return res.status(200).json({
                success: true,
                status: dec.status,
                outcome: dec.outcome,
                message: dec.message,
                orderId: dec.orderId,
            });
        }

        return res.status(200).json({
            success: true,
            status: dec.status,
            outcome: dec.outcome,
            message: dec.message,
            orderId: dec.orderId,
            razorpayOrderId: dec.razorpayOrderId,
            amount: dec.amount,
            currency: dec.currency,
            key: dec.key,
        });
    }

    // 4. ORDER HAS NO GATEWAY ORDER ID (TASK 2 & TASK 4):
    // Check terminal/held conditions first:
    if (order.status === "cancelled" || order.cancellation?.status === "completed") {
        return res.status(200).json({
            success: true,
            status: order.payment.status || "failed",
            outcome: "terminal",
            message: "This order has been cancelled.",
            orderId: order.orderId,
        });
    }
    const isStep4TimeExpired = (order.reservation?.expiresAt && new Date(order.reservation.expiresAt).getTime() < Date.now());
    if ((order.reservation?.state === "released" || order.reservation?.state === "expired" || order.resourcesReleased || isStep4TimeExpired) && !order.gatewayInit?.sentExternalCall) {
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: "The payment window and inventory reservation for this order have expired.",
            orderId: order.orderId,
        });
    }
    if (order.fulfillmentHold?.active) {
        return res.status(200).json({
            success: true,
            status: order.payment.status,
            outcome: "held",
            message: `Order is on hold for review: ${order.fulfillmentHold.reason || "Review required"}`,
            orderId: order.orderId,
        });
    }
    // Only declare terminal due to released reservation if no external call was ever dispatched
    if ((order.reservation?.state === "released" || order.resourcesReleased) && !order.gatewayInit?.sentExternalCall) {
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: "Inventory reservation for this order has expired.",
            orderId: order.orderId,
        });
    }
    const isExpiredNoGw = order.payment?.expiresAt && new Date(order.payment.expiresAt).getTime() <= Date.now();
    // Only declare terminal due to expiry if no external call was ever dispatched
    if (isExpiredNoGw && !order.gatewayInit?.sentExternalCall) {
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: "Payment window for this order has expired.",
            orderId: order.orderId,
        });
    }
    if (order.gatewayInit?.status === "manual_review") {
        return res.status(200).json({
            success: true,
            status: "pending",
            outcome: "held",
            message: "Order initialization is held for review.",
            orderId: order.orderId,
        });
    }
    if (order.gatewayInit?.status === "failed" && !order.gatewayInit?.sentExternalCall) {
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: "Order initialization failed.",
            orderId: order.orderId,
        });
    }

    // ELIGIBLE or NEEDS RECONCILIATION: Reconnect "preparing" to real gateway recovery using shared ensureGatewayOrder!
    const gw = await ensureGatewayOrder(razorpayInstance, order);

    if (gw.kind === "ready" && gw.razorpayOrderId) {
        const orderTotal = gw.order?.pricing?.total ?? order.pricing?.total ?? 0;
        const payablePaise = toPaise(orderTotal);
        if (payablePaise <= 0) {
            return res.status(200).json({
                success: true,
                status: "paid",
                outcome: "paid",
                orderId: order.orderId,
                amount: 0,
                message: "Order is zero-payable.",
            });
        }

        // Reconcile payment status against Razorpay to ensure captured payments are honored
        const rec = await reconcileOrderPayments(razorpayInstance, gw.razorpayOrderId, {
            expectedAmountPaise: payablePaise,
            expectedCurrency: "INR",
        });

        const isNowExpired = isExpiredNoGw || (order.payment?.expiresAt && new Date(order.payment.expiresAt).getTime() <= Date.now());
        const dec = decidePaymentReconciliationOutcome({
            order,
            rec,
            isExpired: isNowExpired,
            payablePaise,
            razorpayOrderId: gw.razorpayOrderId,
        });

        if (dec.decision === "capture_valid") {
            await confirmPaymentCaptured(order._id, {
                paymentId: dec.paymentId,
                amountPaise: dec.amountPaise,
                source: "verify-payment-gateway-recovery",
            });
            await settleCartAfterPayment(order).catch(() => {});
            const fresh = await Order.findById(order._id);
            if (fresh?.fulfillmentHold?.active) {
                return res.status(200).json({
                    success: true,
                    status: "paid",
                    outcome: "held",
                    message: `Payment received, but order is held for review: ${fresh.fulfillmentHold.reason || "Fulfillment hold active"}`,
                    orderId: order.orderId,
                });
            }
            return res.status(200).json({
                success: true,
                status: "paid",
                outcome: "paid",
                orderId: order.orderId,
                message: "Payment successfully verified.",
            });
        }

        if (dec.decision === "mismatch_held") {
            await Order.updateOne(
                { _id: order._id },
                { $set: { "fulfillmentHold.active": true, "fulfillmentHold.reason": dec.reason } }
            );
            return res.status(200).json({
                success: true,
                status: dec.status,
                outcome: dec.outcome,
                message: dec.message,
                orderId: dec.orderId,
            });
        }

        return res.status(200).json({
            success: true,
            status: dec.status,
            outcome: dec.outcome,
            message: dec.message,
            orderId: dec.orderId,
            razorpayOrderId: dec.razorpayOrderId,
            amount: dec.amount,
            currency: dec.currency,
            key: dec.key,
        });
    }

    if (gw.kind === "in_progress") {
        return res.status(200).json({
            success: true,
            status: "pending",
            outcome: "preparing",
            message: "Payment gateway initialization in progress. Please wait a moment.",
            orderId: order.orderId,
        });
    }

    if (gw.kind === "uncertain") {
        return res.status(200).json({
            success: true,
            status: "pending",
            outcome: "verification_pending",
            message: "Payment gateway status is pending confirmation.",
            orderId: order.orderId,
        });
    }

    if (gw.kind === "rejected") {
        if (gw.order?.fulfillmentHold?.active) {
            return res.status(200).json({
                success: true,
                status: "pending",
                outcome: "held",
                message: "Order initialization is held for review.",
                orderId: order.orderId,
            });
        }
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: gw.error?.message || gw.message || "Order initialization rejected.",
            orderId: order.orderId,
        });
    }

    if (gw.kind === "terminal") {
        return res.status(200).json({
            success: true,
            status: "failed",
            outcome: "terminal",
            message: gw.message || "Order is in a terminal state.",
            orderId: order.orderId,
        });
    }

    return res.status(200).json({
        success: true,
        status: "pending",
        outcome: "preparing",
        message: "Payment gateway initialization in progress. Please wait a moment.",
        orderId: order.orderId,
    });
});



// ---------------------------------------------------------------------------
// POST /api/order/webhook — Razorpay server-to-server events.
// Events are PERSISTED before the ACK; processing failures are replayable by
// the sweeper instead of being swallowed behind a fake-success 200.
// ---------------------------------------------------------------------------
const handleRazorpayWebhook = asyncHandler(async (req, res) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
        console.error("[Webhook] RAZORPAY_WEBHOOK_SECRET is not configured — rejecting");
        return res.status(500).json({ message: "Webhook not configured" });
    }

    // 1. Authenticity over the exact raw bytes.
    const signature = req.headers["x-razorpay-signature"];
    const raw = req.rawBody;
    if (!isPlainString(signature) || !raw) {
        return res.status(400).json({ message: "Missing webhook signature" });
    }
    const expected = crypto.createHmac("sha256", webhookSecret).update(raw).digest("hex");
    if (!safeCompare(expected, signature)) {
        console.warn("[Webhook] Rejected event with invalid signature from", req.ip);
        return res.status(400).json({ message: "Invalid signature" });
    }

    const event = req.body || {};

    // 2. Durable acceptance BEFORE acknowledgment.
    const eventId = isPlainString(event.event_id)
        ? event.event_id
        : "h_" + crypto.createHash("sha256").update(raw).digest("hex");

    let doc;
    try {
        doc = await WebhookEvent.create({
            eventId,
            type: String(event.event || "unknown"),
            razorpayOrderId: extractRzpOrderId(event),
            payload: event,
        });
    } catch (err) {
        if (err && err.code === 11000) {
            // Duplicate delivery — already durably accepted earlier.
            return res.status(200).json({ success: true, duplicate: true });
        }
        console.error("[Webhook] Durable persistence FAILED:", err);
        // Could not durably accept → retryable error so Razorpay redelivers.
        return res.status(502).json({ message: "Event not persisted, retry" });
    }

    // 3. Process (best-effort now — the event is durable and replayable).
    try {
        await processWebhookEventDoc(doc);
    } catch (procErr) {
        console.error("[Webhook] Processing error (event stored for replay):", procErr);
        await WebhookEvent.updateOne(
            { _id: doc._id },
            { $set: { lastError: String(procErr.message || procErr).slice(0, 500) }, $inc: { retries: 1 } }
        ).catch(() => {});
    }

    res.status(200).json({ success: true });
});

function extractRzpOrderId(event) {
    const entity = eventEntity(event);
    // payment entities carry order_id; order entities ARE the order id.
    if (!entity) return null;
    return entity.order_id || entity.id || null;
}

/** Razorpay nests the real object under payload.<type>.entity — read it. */
function eventEntity(event) {
    const payload = event.payload || {};
    return (payload.payment && payload.payment.entity) || (payload.order && payload.order.entity) || null;
}

/**
 * Shared event processor for live webhook deliveries AND sweeper replays.
 * Idempotent; terminal states are never resurrected; out-of-order events
 * (failed-then-captured etc.) settle to the truth via atomic claims.
 */
async function processWebhookEventDoc(doc) {
    const event = doc.payload || {};
    const entity = eventEntity(event);
    const rzpOrderId = entity && (entity.order_id || (entity.id && /^order_/i.test(entity.id) ? entity.id : null));

    // Durably set the event's lifecycle state. `processed` is kept in sync for
    // backward compatibility, but a RECOVERABLE event (unmatched) is NEVER
    // burned as processed — the sweeper must retry it later.
    const mark = (state, extra = {}) => WebhookEvent.updateOne(
        { _id: doc._id },
        { $set: { state, processed: state === "processed", processedAt: state === "processed" ? new Date() : doc.processedAt, ...extra } }
    );

    if (event.event === "payment.captured" || event.event === "order.paid") {
        if (!rzpOrderId) { await mark("manual_review", { lastError: "no_order_id_in_event" }); return; }
        const order = await Order.findOne({ "payment.razorpayOrderId": rzpOrderId });
        if (!order) {
            // Event arrived BEFORE the local order mapping is visible — keep it
            // recoverable so a later replay (after create commits) can settle it.
            await mark("unmatched", { lastError: "order_not_found_yet", nextAttemptAt: new Date(Date.now() + 30000) });
            return;
        }
        if (["paid", "refunded"].includes(order.payment.status)) { await mark("processed"); return; }

        const expectedPaise = toPaise(order.pricing?.total || 0);
        if (!isValidStoreId(order.storeId) || order.payment.method === "cod" || expectedPaise <= 0) {
            await mark("manual_review", { lastError: "invalid_order_context" }); return;
        }
        let payment = event.payload?.payment?.entity;
        if (!payment) {
            // An order.paid payload may contain only an order. Never use its ID as a payment ID.
            const rec = await reconcileOrderPayments(razorpayInstance, rzpOrderId, {
                expectedAmountPaise: expectedPaise, expectedCurrency: "INR",
            });
            if (rec.outcome !== RZP_OUTCOME.CAPTURED_VALID) {
                await mark("unmatched", { lastError: "capture_unconfirmed", nextAttemptAt: new Date(Date.now() + 30000) }); return;
            }
            payment = rec.payment;
        }
        if (!isPlainString(payment.id) || payment.order_id !== rzpOrderId ||
            payment.status !== "captured" || payment.amount !== expectedPaise || payment.currency !== "INR" ||
            (event.payload?.order?.entity && event.payload.order.entity.id !== rzpOrderId)) {
            await mark("manual_review", { lastError: "capture_details_mismatch" }); return;
        }
        // SHARED transition — same atomic conditional claim as browser + sweeper.
        const claimed = await confirmPaymentCaptured(order._id, {
            paymentId: payment.id,
            amountPaise: expectedPaise,
            source: "webhook",
        });
        if (claimed) {
            console.log(`[Webhook] Order ${claimed.orderId} confirmed PAID via webhook`);
            fulfillPaidOrder(claimed);
            settleCartAfterPayment(claimed).catch(() => {});
        } else {
            console.log(`[Webhook] Paid-claim skipped for ${order.orderId} (terminal / concurrent / held)`);
        }
        await mark("processed");
        return;
    }

    if (event.event === "payment.failed") {
        if (!rzpOrderId) { await mark("processed"); return; }
        const order = await Order.findOne({ "payment.razorpayOrderId": rzpOrderId });
        if (!order) { await mark("unmatched", { lastError: "order_not_found_yet", nextAttemptAt: new Date(Date.now() + 30000) }); return; }
        // A FAILED ATTEMPT is not the order's final state — record the attempt
        // only (a later success within the window still confirms). The sweeper
        // settles genuine expiry, so we never fail the order from the browser.
        if (order.payment.status === "pending" && entity.id) {
            const already = order.timeline.some(
                (t) => t.status === "Payment Attempt Failed" && t.description?.includes(entity.id || "")
            );
            if (!already) {
                await Order.updateOne(
                    { _id: order._id, "payment.status": "pending" },
                    { $push: { timeline: { status: "Payment Attempt Failed", description: `Razorpay reported attempt ${entity.id} as failed (order still open for retry)`, date: new Date() } } }
                );
            }
        }
        await mark("processed");
        return;
    }

    // Unhandled event type — durably recorded, nothing to do.
    await mark("processed");
}

// ---------------------------------------------------------------------------
// Durable, resumable Shiprocket pipeline
// ---------------------------------------------------------------------------

/**
 * Thin trigger for the admin "push" action and legacy callers. The real durable,
 * resumable pipeline lives in services/fulfillmentWorker.js (DB-backed lease
 * claims, staged reconciliation, backoff). This only kicks a claimed run for low
 * latency; the sweeper drives it to completion regardless. No route/signature
 * change — kept so existing callers keep working.
 */
async function pushToShiprocket(order) {
    const id = order && order._id ? order._id : order;
    return runFulfillmentForOrder(id);
}

// ---------------------------------------------------------------------------
// TRACKING — single provider normalization layer now lives in
// services/shiprocketTracking.js. Re-exported here so existing consumers and
// the node:test suite keep importing from the controller with no route change.
// ---------------------------------------------------------------------------
export { normalizeTrackingResult, sanitizeTrackingForPublic, mapShipmentStatus, STATUS_RANK };

/**
 * Determines whether an undated (eventTime is missing or null) special logistics event
 * is safe to apply to the order's delivery.status without regressing an established state.
 */
export function isSafeUndatedSpecialTransition(currentDeliveryStatus, incomingMappedStatus) {
    if (!currentDeliveryStatus || currentDeliveryStatus === incomingMappedStatus) {
        return true;
    }
    // Established RTO progression states and terminal exception states:
    const ESTABLISHED_SPECIAL_STATES = new Set([
        "undelivered",
        "rto_initiated",
        "rto_in_transit",
        "rto_out_for_delivery",
        "rto_delivered",
        "lost",
        "damaged",
        "cancelled",
    ]);
    // If the order has already reached an established RTO or terminal exception state,
    // an undated snapshot cannot overwrite it.
    if (ESTABLISHED_SPECIAL_STATES.has(currentDeliveryStatus)) {
        return false;
    }
    // Standard forward progression states (pending, picked_up, shipped, in_transit, out_for_delivery)
    // can legitimately accept an undated exception (e.g. current snapshot reporting damaged).
    return true;
}

/**
 * Forward-only status sync from a Shiprocket tracking payload. Advances the
 * stored order, records the timeline entry and emails the customer when the
 * courier reports a genuinely newer stage. Never downgrades; never touches
 * cancelled/returned orders; no-op when nothing changed.
 */
// Re-read under a transaction so a concurrent cancellation, reassignment or newer
// scan cannot be overwritten. Email and delivery changes commit together.
export async function commitTracking(order, raw, webhook = false) {
    return withTransaction(async session => {
        const fresh = await Order.findOne({ _id: order._id, storeId: order.storeId }).session(session);
        requireMatch(fresh && fresh.orderId === order.orderId);
        const n = verifiedTracking(fresh, raw, webhook);
        if (blockedShipment(fresh)) return null;
        const last = fresh.delivery?.lastEventAt?.getTime();
        const at = parseShiprocketDate(n.eventTime)?.getTime();
        const state = fresh.delivery?.status;
        if (last && at && at < last) return null;
        if (fresh.status === "delivered" && n.mappedStatus !== "delivered") return null;
        if (state?.startsWith("rto_") && !n.mappedStatus?.startsWith("rto_")) return null;
        if (["lost","damaged","cancelled"].includes(state) && n.mappedStatus !== state && (!at || at <= (last || 0))) return null;
        if (STATUS_RANK[n.mappedStatus] < STATUS_RANK[fresh.status]) return null;
        await syncOrderFromShipment(fresh, n, session);
        return n;
    });
}

function blockedShipment(order) {
    return ["cancelled","returned"].includes(order.status) || order.fulfillmentHold?.active ||
        order.fulfillment?.stage === "manual_review" ||
        ["requested","completed"].includes(order.cancellation?.status) ||
        (order.payment?.method !== "cod" && order.payment?.status !== "paid");
}

export async function syncOrderFromShipment(orderDoc, trackingPayload, session = null) {
    try {
        if (!trackingPayload || ["cancelled", "returned"].includes(orderDoc.status) || ["requested", "completed"].includes(orderDoc.cancellation?.status)) return;
        // Normalize exactly once: raw -> canonical, canonical -> reuse.
        const normalized = trackingPayload?.__canonical === true ? trackingPayload : normalizeTrackingResult(trackingPayload);
        if (!normalized) return;
        const n = normalized;
        const srStatus = n?.currentStatus || n?.shipmentStatus;
        if (!srStatus) return;

        // Authoritative tracking evidence (webhook or sweep) self-heals stale fulfillment stages
        if (orderDoc.fulfillment && ["pickup_pending", "courier_assigned"].includes(orderDoc.fulfillment.stage)) {
            if (isPickupAlreadyEstablished(normalized)) {
                const previousStage = orderDoc.fulfillment.stage;
                orderDoc.fulfillment.stage = "complete";
                orderDoc.fulfillment.stageConfirmedAt = new Date();
                orderDoc.fulfillment.lastError = null;
                orderDoc.fulfillment.nextAttemptAt = null;
                console.log(`[Sync] ${orderDoc.orderId} repaired stale fulfillment stage '${previousStage}' -> 'complete' via authoritative tracking (${srStatus})`);
            }
        }

        // Already-canonical payloads (from webhook fast path) skip re-normalize.
        const mapped = normalized.mappedStatus;
        // Future RTO/undelivered/logistics states are logistics-only: they must
        // never move customer order.status to delivered. Track them in
        // delivery.status instead. For now the webhook only persists raw
        // tracking (no refund/stock/email automation).
        if (mapped && (mapped.startsWith("rto_") || mapped === "undelivered" || mapped === "lost" || mapped === "damaged" || mapped === "cancelled")) {
            // Chronology: never advance lastEventAt backward; RTO never moves backward.
            const RTO_RANK = { undelivered: 1, rto_initiated: 2, rto_in_transit: 3, rto_out_for_delivery: 4, rto_delivered: 5 };
            const existingRank = RTO_RANK[orderDoc.delivery?.status] ?? -1;
            const incomingRank = RTO_RANK[mapped] ?? -1;
            const prevEvent = orderDoc.delivery?.lastEventAt ? new Date(orderDoc.delivery.lastEventAt).getTime() : 0;
            const incomingEventDate = parseShiprocketDate(normalized?.eventTime);
            const incomingEvent = incomingEventDate ? incomingEventDate.getTime() : 0;

            const isStaleRto = existingRank !== -1 && incomingRank !== -1 && incomingRank < existingRank;
            const hasValidTimestamps = Number.isFinite(incomingEvent) && incomingEvent > 0 && Number.isFinite(prevEvent) && prevEvent > 0;
            const isStaleChronology = hasValidTimestamps && incomingEvent < prevEvent;
            const isSameTimestampConflict = hasValidTimestamps && incomingEvent === prevEvent && orderDoc.delivery?.status && orderDoc.delivery.status !== mapped;
            const isUndatedRegression = (!incomingEvent || !Number.isFinite(incomingEvent) || incomingEvent <= 0) && Number.isFinite(prevEvent) && prevEvent > 0 && !isSafeUndatedSpecialTransition(orderDoc.delivery?.status, mapped);

            orderDoc.delivery = orderDoc.delivery || {};
            orderDoc.shiprocket = orderDoc.shiprocket || {};
            if (normalized.etd) { const d = parseShiprocketDate(normalized.etd); if (d) orderDoc.delivery.expectedDeliveryAt = d; }
            orderDoc.delivery.lastSyncedAt = new Date();
            if (normalized.awb) orderDoc.shiprocket.awbCode = normalized.awb;
            if (normalized.courierName) orderDoc.shiprocket.courierName = normalized.courierName;
            if (normalized.trackUrl) orderDoc.shiprocket.trackingUrl = normalized.trackUrl;

            if (isStaleRto || isStaleChronology || isSameTimestampConflict || isUndatedRegression) {
                console.log(`[Sync] ${orderDoc.orderId} stale/conflicting/undated logistics event ignored (${mapped} @ ${normalized?.eventTime} vs current ${orderDoc.delivery?.status} @ ${orderDoc.delivery?.lastEventAt})`);
                await orderDoc.save();
                return;
            }

            orderDoc.delivery.status = mapped;
            orderDoc.delivery.rawStatus = String(srStatus);
            if (normalized.rawStatus !== null && normalized.rawStatus !== undefined) orderDoc.delivery.rawStatusCode = String(normalized.rawStatus);
            if (Number.isFinite(incomingEvent) && incomingEvent > prevEvent && incomingEventDate) orderDoc.delivery.lastEventAt = incomingEventDate;
            await orderDoc.save();
            console.log(`[Sync] Order ${orderDoc.orderId} logistics '${mapped}' (RTO separate)`);
            return;
        }
        const curRank = STATUS_RANK[orderDoc.status] ?? -1;
        const newRank = mapped ? (STATUS_RANK[mapped] ?? -1) : -1;
        const effectiveRank = Math.max(curRank, newRank);

        // Gap Fix: Even if tracking status is unchanged, check if a missing dispatch marker needs repair!
        // Authoritative tracking evidence (or current order status) indicates dispatch:
        if (effectiveRank >= STATUS_RANK.shipped && orderDoc.reservation?.state === "held") {
            // The document save below records the dispatch in the same transaction.
            orderDoc.reservation.state = "return_pending";
        }

        // Same-status refresh: persist newer metadata, skip transition side-effects.
        if (orderDoc.shiprocket.status === srStatus && newRank <= curRank) {
            // Metadata refresh is independent of chronology: persist ETD/URL/AWB
            // always; advance lastEventAt only when event time is newer.
            const prevEvent = orderDoc.delivery?.lastEventAt ? new Date(orderDoc.delivery.lastEventAt).getTime() : 0;
            const nextEventDate = parseShiprocketDate(normalized?.eventTime);
            const nextEvent = nextEventDate ? nextEventDate.getTime() : Number.NaN;
            orderDoc.delivery = orderDoc.delivery || {};
            if (Number.isFinite(nextEvent) && nextEvent > prevEvent && nextEventDate) orderDoc.delivery.lastEventAt = nextEventDate;
            if (normalized?.etd) { const d = parseShiprocketDate(normalized.etd); if (d) orderDoc.delivery.expectedDeliveryAt = d; }
            orderDoc.delivery.lastSyncedAt = new Date();
            if (normalized?.awb) orderDoc.shiprocket.awbCode = normalized.awb;
            if (normalized?.courierName) orderDoc.shiprocket.courierName = normalized.courierName;
            if (normalized?.trackUrl) orderDoc.shiprocket.trackingUrl = normalized.trackUrl;
            await orderDoc.save();
            console.log(`[Tracking] ${orderDoc.orderId} metadata refreshed for same status`);
            return;
        }
        orderDoc.shiprocket.status = srStatus;
        orderDoc.delivery = orderDoc.delivery || {};
        orderDoc.delivery.rawStatus = String(srStatus);
        if (normalized.rawStatus !== null && normalized.rawStatus !== undefined) orderDoc.delivery.rawStatusCode = String(normalized.rawStatus);
        const prevEvent = orderDoc.delivery?.lastEventAt ? new Date(orderDoc.delivery.lastEventAt).getTime() : 0;
        const incomingEventDate = parseShiprocketDate(normalized?.eventTime);
        const incomingEvent = incomingEventDate ? incomingEventDate.getTime() : 0;
        if (Number.isFinite(incomingEvent) && incomingEvent > prevEvent && incomingEventDate) orderDoc.delivery.lastEventAt = incomingEventDate;
        if (normalized.etd) { const d = parseShiprocketDate(normalized.etd); if (d) orderDoc.delivery.expectedDeliveryAt = d; }
        if (normalized.awb) orderDoc.shiprocket.awbCode = normalized.awb;
        if (normalized.courierName) orderDoc.shiprocket.courierName = normalized.courierName;
        if (normalized.trackUrl) orderDoc.shiprocket.trackingUrl = normalized.trackUrl;
        orderDoc.delivery.lastSyncedAt = new Date();

        if (mapped && newRank > curRank) {
            // Check fresh database state conditionally so out-of-order responses never regress newer state or overwrite cancellation
            const fresh = session ? orderDoc : await Order.findById(orderDoc._id).select("status cancellation reservation").lean();
            if (!fresh || ["cancelled", "returned"].includes(fresh.status) || ["requested", "completed"].includes(fresh.cancellation?.status)) {
                return;
            }
            const freshRank = STATUS_RANK[fresh.status] ?? -1;
            if (newRank <= freshRank) {
                // Out-of-order or older tracking update — do not regress
                return;
            }

            orderDoc.status = mapped;
            orderDoc.delivery.status = mapped;
            if (newRank >= STATUS_RANK.shipped && orderDoc.reservation?.state === "held") {
                orderDoc.reservation.state = "return_pending";
            }
            if (mapped === "delivered" && orderDoc.payment?.method === "cod") {
                orderDoc.codAccounting = orderDoc.codAccounting || {};
                orderDoc.codAccounting.collectedAtDelivery = true;
                orderDoc.codAccounting.collectedAmountPaise = Math.round(Number(orderDoc.pricing?.total || 0) * 100);
                orderDoc.codAccounting.collectedAt = new Date();
                if (orderDoc.codAccounting.remittanceStatus === "none" || !orderDoc.codAccounting.remittanceStatus) {
                    orderDoc.codAccounting.remittanceStatus = "pending";
                }
            }
            orderDoc.timeline.push({
                status: mapped.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
                description: `Courier update from ${orderDoc.shiprocket.courierName || "Shiprocket"}: ${srStatus}`,
                date: new Date(),
            });
            await orderDoc.save();

            // Durably enqueue the status email via the outbox — fire-and-forget
            // SMTP here used to silently drop customer notifications on failure.
            await enqueueShippingEmail(orderDoc._id, mapped, { session });
            console.log(`[Sync] Order ${orderDoc.orderId} advanced to '${mapped}' (courier: ${srStatus})`);
        } else {
            await orderDoc.save();
        }
    } catch (err) {
        if (session) throw err;
        // Sync is best-effort — never break the tracking response over it
        console.error(`[Sync] Status sync failed for ${orderDoc.orderId}:`, err.message);
    }
}

// ---------------------------------------------------------------------------
// Customer order reads
// ---------------------------------------------------------------------------

/** GET /api/order/my-orders — authenticated user's orders */
function evaluateResumeEligibility(order) {
    if (!order) return { canResumePayment: false, cannotResumeReason: "Order not found." };
    const method = (order.payment?.method || "").toLowerCase();
    const isOnline = method && method !== "cod";
    if (!isOnline) {
        return { canResumePayment: false, cannotResumeReason: "Only online payment orders can be resumed." };
    }
    if (order.payment?.status === "paid") {
        return { canResumePayment: false, cannotResumeReason: "Payment has already been confirmed." };
    }
    if (order.status === "cancelled" || order.cancellation?.status === "completed") {
        return { canResumePayment: false, cannotResumeReason: "This order has been cancelled." };
    }
    if (order.fulfillmentHold?.active) {
        return { canResumePayment: false, cannotResumeReason: "This order is under manual review." };
    }
    const isExpired = order.reservation?.state === "released" ||
                      order.reservation?.state === "expired" ||
                      Boolean(order.resourcesReleased) ||
                      (order.reservation?.expiresAt && new Date(order.reservation.expiresAt).getTime() < Date.now());
    if (isExpired) {
        return { canResumePayment: false, cannotResumeReason: "Payment window has expired." };
    }
    return { canResumePayment: true, cannotResumeReason: null };
}

function customerLifecycleFields(o) {
    // Keep the public summaries, not worker leases, failure logs or payment internals.
    if (o.refund) delete o.refund;
    if (o.cancellation) o.cancellation = { status: o.cancellation.status, courierOutcome: o.cancellation.courierOutcome };
    if (o.reservation) o.reservation = { state: o.reservation.state };
    if (o.fulfillment) o.fulfillment = { stage: o.fulfillment.stage };
    if (o.payment) delete o.payment.razorpayRefundId;
    return o;
}

const getUserOrders = asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 50);
    const skip = (page - 1) * limit;

    const verifiedStoreId = requestStoreId(req);

    // Strict customer order ownership: authenticated customer can only view orders owned by their user ID
    const orderFilter = {
        storeId: verifiedStoreId,
        user: req.user._id,
    };

    const orders = await Order.find(orderFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select("-__v -notificationEmail -checkoutPayloadHash -checkoutKey -payment.checkoutTokenHash -payment.razorpaySignature");

    // A partial page has an exact total unless it is an empty page beyond page 1.
    const total = orders.length < limit && (skip === 0 || orders.length > 0)
        ? skip + orders.length
        : await Order.countDocuments(orderFilter);

    res.set?.("Cache-Control", "private, no-store");
    const enrichedOrders = orders.map((order) => {
        const o = order.toObject ? order.toObject() : { ...order };
    if (Array.isArray(o.items)) {
        o.items = o.items.map((item) => {
            const prodRef = item.productId;
            const prodImg = (prodRef && typeof prodRef === 'object') ? prodRef.mainImage : null;
            return {
                ...item,
                image: item.image || prodImg || '',
            };
        });
    }
        const eligibility = evaluateCancellationEligibility(o, { isCustomer: true });
        o.canCancel = eligibility.canCancel;
        o.cannotCancelReason = eligibility.cannotCancelReason;
        o.cancellationSummary = buildCustomerCancellationSummary(o);
        o.refundSummary = buildCustomerRefundSummary(o);
        const resumeInfo = evaluateResumeEligibility(o);
        o.canResumePayment = resumeInfo.canResumePayment;
        o.cannotResumeReason = resumeInfo.cannotResumeReason;
        return customerLifecycleFields(o);
    });

    res.status(200).json({
        success: true,
        orders: enrichedOrders,
        pagination: { page, limit, totalCount: total, totalPages: Math.ceil(total / limit) },
    });
});

/** GET /api/order/:id — single order details (own order only, or admin) */
const getOrderById = asyncHandler(async (req, res) => {
    const verifiedStoreId = requestStoreId(req);
    if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new AppError("Order not found", 404);

    const query = {
        _id: req.params.id,
        user: req.user._id, storeId: verifiedStoreId,
    };

    const order = await Order.findOne(query)
        .populate("items.productId", "name mainImage")
        .select("-notificationEmail -checkoutPayloadHash -checkoutKey -payment.checkoutTokenHash -payment.razorpaySignature");

    if (!order) throw new AppError("Order not found", 404);

    const o = order.toObject ? order.toObject() : { ...order };
    if (Array.isArray(o.items)) {
        o.items = o.items.map((item) => {
            const prodRef = item.productId;
            const prodImg = (prodRef && typeof prodRef === 'object') ? prodRef.mainImage : null;
            return {
                ...item,
                image: item.image || prodImg || '',
            };
        });
    }
    const eligibility = evaluateCancellationEligibility(o, { isCustomer: true });
    o.canCancel = eligibility.canCancel;
    o.cannotCancelReason = eligibility.cannotCancelReason;
    o.cancellationSummary = buildCustomerCancellationSummary(o);
    o.refundSummary = buildCustomerRefundSummary(o);
    const resumeInfo = evaluateResumeEligibility(o);
    o.canResumePayment = resumeInfo.canResumePayment;
    o.cannotResumeReason = resumeInfo.cannotResumeReason;

    res.set("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, order: customerLifecycleFields(o) });
});

/**
 * POST /api/order/:id/cancel — Customer cancellation endpoint
 */
const cancelUserOrder = asyncHandler(async (req, res) => {
    const { reason, details } = req.body || {};
    if (!reason || typeof reason !== "string" || !reason.trim()) {
        throw new AppError("A cancellation reason is required.", 400);
    }
    const cleanReason = String(reason).trim().slice(0, 200);
    const cleanDetails = details ? String(details).trim().slice(0, 500) : "";
    const fullReason = cleanDetails ? `${cleanReason}: ${cleanDetails}` : cleanReason;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        throw new AppError("Order not found", 404);
    }

    const verifiedStoreId = requestStoreId(req);

    // Resolve order with strict user ownership and store isolation
    const query = {
        _id: req.params.id,
        user: req.user._id, storeId: verifiedStoreId,
    };
    const order = await Order.findOne(query);
    if (!order) {
        throw new AppError("Order not found", 404);
    }

    const result = await processOrderCancellation(order._id, {
        storeId: verifiedStoreId, reason: fullReason,
        cancelledBy: "customer",
        actorId: req.user._id,
    });

    const eligibility = evaluateCancellationEligibility(result.order, { isCustomer: true });
    const orderSummary = result.order.toObject ? result.order.toObject() : { ...result.order };
    for (const key of ["checkoutKey","checkoutPayloadHash","notificationEmail","refund","fulfillment","gatewayInit"])
        delete orderSummary[key];
    orderSummary.payment = { method: result.order.payment?.method, status: result.order.payment?.status };
    res.set("Cache-Control", "private, no-store");
    orderSummary.canCancel = eligibility.canCancel;
    orderSummary.cannotCancelReason = eligibility.cannotCancelReason;
    orderSummary.cancellationSummary = buildCustomerCancellationSummary(result.order);
    orderSummary.refundSummary = buildCustomerRefundSummary(result.order);

    res.status(200).json({
        success: true,
        finalized: result.finalized,
        confirmationPending: result.confirmationPending || false,
        alreadyCancelled: result.alreadyCancelled || false,
        courierOutcome: result.courierOutcome,
        refund: orderSummary.refundSummary,
        message: result.message,
        order: customerLifecycleFields(orderSummary),
    });
});

// Tracking is resolved only after the store and caller have matched a local order.
// The cache contains verified scans only. Stored status is display-only, never a scan.
async function trackingResponse(query, mode) {
    let order = await Order.findOne(query);
    if (!order) throw new AppError("No matching shipment or order found.", 404);
    const sr = order.shiprocket || {};
    let scan = null;
    const hasRef = validAwb(sr.awbCode) || sr.orderId;
    if (hasRef && !blockedShipment(order)) {
        const key = JSON.stringify([order.storeId, order._id, sr.awbCode, sr.orderId, sr.shipmentId,
            order.status, order.delivery?.lastEventAt, order.delivery?.status]);
        const normalized = await resolveTracking(key, async () => {
            const raw = validAwb(sr.awbCode) ? await shiprocket.trackByAWB(sr.awbCode)
                : await shiprocket.trackByShiprocketOrderId(sr.orderId);
            return verifiedTracking(order, raw);
        });
        if (normalized) {
            try { scan = await commitTracking(order, normalized); }
            catch (e) {
                if (e.code !== 11000 && e.code !== "CARRIER_CONFLICT") throw e;
            }
        }
        order = await Order.findOne({ ...query, _id: order._id });
        if (!order) throw new AppError("No matching shipment or order found.", 404);
    }
    const saved = order.shiprocket || {};
    const awb = validAwb(saved.awbCode) ? saved.awbCode : null;
    const delivery = order.delivery || {};
    const special = delivery.status?.startsWith("rto_") || ["lost","damaged","undelivered","cancelled"].includes(delivery.status);
    const status = ["returned","cancelled","delivered"].includes(order.status) ? order.status
        : special ? delivery.status : order.status;
    const publicOrder = { status: order.status, delivery: { status } };
    const tracking = {
        courier_name: saved.courierName || null,
        current_status: status.replace(/_/g," "),
        awb, etd: delivery.expectedDeliveryAt || null,
        shipment_track_activities: [],
    };
    if (mode !== "awb") {
        publicOrder.orderId = order.orderId;
        publicOrder.shiprocket = { courierName: saved.courierName, awbCode: awb,
            trackingUrl: trackingLink(awb), status: tracking.current_status };
        tracking.track_url = trackingLink(awb);
        if (scan && scan.awb === awb && scan.mappedStatus === status)
            tracking.shipment_track_activities = sanitizeTrackingForPublic(scan).shipment_track_activities;
        if (mode === "order") publicOrder.items = order.items.map(({name,quantity,image,price}) => ({name,quantity,image,price}));
    }
    return { success: true, trackType: mode, storeId: order.storeId, order: publicOrder, awb, tracking,
        trackingError: hasRef && !scan && !blockedShipment(order) && order.status !== "delivered"
            ? "Showing the last verified shipment status." : null };
}

const trackOrder = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new AppError("Order not found", 404);
    res.json(await trackingResponse({
        _id: req.params.id, user: req.user._id, storeId: requestStoreId(req),
    }, "account"));
});

const trackOrderPublic = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const { orderId, email, awb } = req.body || {};
    const storeId = requestStoreId(req);
    if (awb !== undefined) {
        if (email !== undefined || orderId !== undefined || typeof awb !== "string" || !validAwb(awb.trim()))
            throw new AppError("Invalid tracking number.", 400);
        return res.json(await trackingResponse({storeId, "shiprocket.awbCode": awb.trim()}, "awb"));
    }
    if (typeof orderId !== "string" || !/^[\w-]{1,40}$/.test(orderId.trim()) ||
        typeof email !== "string" || !email.trim() || email.trim().length > 254)
        throw new AppError("Enter the Order ID and confirmation email.", 400);
    const address = email.trim().toLowerCase();
    return res.json(await trackingResponse({ storeId, orderId: orderId.trim().toUpperCase(), $or: [
        { notificationEmail: address },
        { user: null, isGuest: true, notificationEmail: null, "shippingAddress.email": address },
    ] }, "order"));
});

// ---------------------------------------------------------------------------
// ADMIN ENDPOINTS
// ---------------------------------------------------------------------------

/** GET /api/order/admin/all — all orders with search, status filter, and pagination */
const getAllOrders = asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;
    const status = req.query.status;
    const scope = reportingScope(req.query.storeId);
    if (status !== undefined && typeof status !== "string") throw new AppError("Invalid status filter", 400);

    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : (typeof req.query.q === 'string' ? req.query.q.trim() : '');
    const search = escapeRegex(rawSearch);

    const andClauses = [scope.match];

    // Status filter
    if (status && status !== 'all') {
        if (status === 'hold') {
            andClauses.push({ 'fulfillmentHold.active': true });
        } else {
            andClauses.push({ status });
        }
    }

    // Search filter across order ID, recipient name/email/phone, gateway ID, and user account
    if (search) {
        const searchRegex = new RegExp(search, 'i');
        let matchingUserIds = [];
        try {
            const matchingUsers = await User.find({
                ...scope.match, role: "user",
                $or: [
                    { name: searchRegex },
                    { email: searchRegex },
                    { phone: searchRegex },
                ],
            }).select('_id storeId').lean();
            matchingUserIds = matchingUsers;
        } catch (e) {
            matchingUserIds = [];
        }

        const searchOr = [
            { orderId: searchRegex },
            { 'shippingAddress.firstName': searchRegex },
            { 'shippingAddress.lastName': searchRegex },
            { 'shippingAddress.email': searchRegex },
            { 'shippingAddress.phone': searchRegex },
            { 'payment.razorpayPaymentId': searchRegex },
        ];

        if (matchingUserIds.length > 0) {
            for (const storeId of new Set(matchingUserIds.map(user => user.storeId))) {
                searchOr.push({ storeId, isGuest: { $ne: true },
                    user: { $in: matchingUserIds.filter(user => user.storeId === storeId).map(user => user._id) } });
            }
        }

        andClauses.push({ $or: searchOr });
    }

    const filter = andClauses.length > 0 ? { $and: andClauses } : {};

    const [orders, total] = await Promise.all([
        Order.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate('user', 'name email phone storeId role')
            .populate('items.productId', 'mainImage galleryImages')
            .select('-__v -payment.checkoutTokenHash -payment.razorpaySignature -checkoutKey -checkoutPayloadHash'),
        Order.countDocuments(filter),
    ]);

    const sanitizedOrders = orders.map((order) => {
        const doc = order.toObject ? order.toObject() : { ...order };
        if (doc.isGuest || doc.user?.role !== "user" || doc.user?.storeId !== doc.storeId) doc.user = null;
        if (Array.isArray(doc.items)) {
            doc.items = doc.items.map((item) => {
                const prodRef = item.productId;
                const prodImg = (prodRef && typeof prodRef === 'object') ? (prodRef.mainImage || (Array.isArray(prodRef.galleryImages) && prodRef.galleryImages[0]?.url)) : null;
                return {
                    ...item,
                    productId: (prodRef && typeof prodRef === 'object' && prodRef._id) ? prodRef._id : prodRef,
                    image: item.image || prodImg || '',
                };
            });
        }
        return doc;
    });

    res.status(200).json({
        success: true,
        storeId: scope.id, orders: sanitizedOrders,
        pagination: { page, limit, totalCount: total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
});

/** PUT /api/order/admin/:id/status — update order status */
const updateOrderStatus = asyncHandler(async (req, res) => {
    const { status, description, override, overrideReason } = req.body;

    // Cancellation runs through the dedicated handler (courier cancel, refund, gated stock release)
    if (status === "cancelled") {
        return cancelOrder(req, res);
    }

    if (status === "returned") return confirmReturnOrder(req, res);
    const { order, changed } = await executeOrderTransition(req.params.id, status, {
        description,
        adminUser: req.admin,
        isOverride: !!override,
        overrideReason: overrideReason || (override ? description : ""),
    });

    res.status(200).json({ success: true, order, changed });
});

/**
 * POST /api/order/admin/:id/cancel — cancel with EXPLICIT lifecycle steps via shared service
 */
function verifyAdminStore(req, order) {
    if (!isValidStoreId(order.storeId) || req.body?.storeId !== order.storeId)
        throw new AppError("Confirm the correct store and refresh this order.", 409);
}

const cancelOrder = asyncHandler(async (req, res) => {
    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);

    verifyAdminStore(req, order);
    const result = await processOrderCancellation(order._id, {
        storeId: order.storeId, reason: req.body.reason || "Order cancelled by admin",
        cancelledBy: "admin",
        actorId: req.user?._id || null,
    });

    res.status(200).json({
        success: true,
        order: result.order,
        refund: result.refund,
        courierCancel: result.courierOutcome,
        finalized: result.finalized,
        message: result.message,
    });
});

/** POST /api/order/admin/:id/refund — initiate/refresh a refund */
const adminRefundOrder = asyncHandler(async (req, res) => {
    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);

    verifyAdminStore(req, order);
    if (!["cancelled","returned"].includes(order.status) && !order.fulfillmentHold?.active && !order.refund?.status)
        throw new AppError("Confirm cancellation or physical return before refunding.", 409);
    const refund = await refundPaidOrder(order);
    res.status(200).json({ success: true, refund, order, message: "Refund " + refund.status });
});

/** POST /api/order/admin/:id/push-shiprocket — resumable courier push */
const adminPushToShiprocket = asyncHandler(async (req, res) => {
    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);

    if (!isValidStoreId(order.storeId) || (req.body?.storeId && req.body.storeId !== order.storeId)) {
        throw new AppError("Check the order store before dispatch.", 409);
    }
    if (["cancelled", "returned"].includes(order.status)) {
        throw new AppError("Cannot push a cancelled/returned order.", 400);
    }
    if (order.payment.method !== "cod" && order.payment.status !== "paid") {
        throw new AppError("Cannot push an unpaid order. Payment must be completed first.", 400);
    }
    if (order.fulfillment?.stage === "complete") {
        return res.status(200).json({ success: true, order, message: "Fulfillment pipeline already complete" });
    }

    if (order.fulfillment?.stage === "manual_review") throw new AppError("Review carrier mapping before dispatch.", 409);
    await pushToShiprocket(order);

    const fresh = await Order.findOne({_id: order._id, storeId:order.storeId});
    if (!fresh || fresh.fulfillment?.stage === "manual_review") throw new AppError("Review carrier mapping before dispatch.", 409);
    res.status(200).json({
        success: true,
        order: fresh,
        message: fresh.fulfillment?.lastError
            ? `Push incomplete — stage: ${fresh.fulfillment.stage || "none"}; error: ${fresh.fulfillment.lastError}`
            : `Push processed — stage: ${fresh.fulfillment?.stage || "none"}`,
    });
});

/**
 * GET /api/order/check-serviceability?pincode=...&cod=...
 * Public serviceability check endpoint for frontend / customer checkout.
 */
const checkDeliveryServiceability = asyncHandler(async (req, res) => {
    const { pincode, cod } = req.query;
    if (!pincode) {
        throw new AppError("PIN code is required.", 400);
    }
    const isCod = cod === "true" || cod === "1";
    const storeId = requestStoreId(req);
    if (typeof pincode !== "string" || !/^\d{6}$/.test(pincode.trim())) throw new AppError("Invalid PIN code.", 400);
    res.set("Cache-Control", "private, no-store");
    const { reason, ...result } = await shiprocket.checkPincodeServiceability(pincode, { isCod, storeId });
    res.status(200).json({
        success: true,
        pincode: String(pincode).trim(),
        storeId,
        ...result,
    });
});

/**
 * POST /api/order/admin/:id/cod-reconcile
 * Admin endpoint to explicitly reconcile COD cash collection and courier remittance.
 */
const codReconcileOrder = asyncHandler(async (req, res) => {
    const { action, amount, utr, notes, discrepancyReason } = req.body || {};
    if (!["confirm_remittance", "record_discrepancy", "confirm_collection"].includes(action)) {
        throw new AppError("Valid action ('confirm_remittance', 'record_discrepancy', 'confirm_collection') is required.", 400);
    }

    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);
    verifyAdminStore(req, order);
    if (order.payment?.method !== "cod") {
        throw new AppError("Only Cash on Delivery (COD) orders can be reconciled through this workflow.", 400);
    }

    const adminEmail = req.admin?.email || req.user?.email || "admin";
    order.codAccounting = order.codAccounting || {
        amountDuePaise: toPaise(order.pricing?.total || 0),
        remittanceStatus: "none",
    };

    if (order.codAccounting.remittanceStatus === "remitted") throw new AppError("Already remitted.", 409);
    if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(toPaise(amount))))
        throw new AppError("Enter a positive amount.", 400);
    if (action === "confirm_remittance" && (!order.codAccounting.collectedAtDelivery || !order.codAccounting.collectedAmountPaise))
        throw new AppError("Confirm COD collection before remittance.", 409);
    order.$where = { storeId:order.storeId, "codAccounting.remittanceStatus":{ $ne:"remitted" },
        "codAccounting.collectedAmountPaise":order.codAccounting.collectedAmountPaise || { $in:[0,null] } };
    if (action === "confirm_collection") {
        if (amount === undefined || toPaise(amount) !== toPaise(order.pricing.total))
            throw new AppError("Collection differs from the order. Record a discrepancy for review.", 409);
        if (order.status !== "delivered" || order.codAccounting.collectedAtDelivery)
            throw new AppError("Check delivery and existing collection before recording COD.", 409);
        order.codAccounting.remittanceStatus = "pending";
        order.codAccounting.collectedAtDelivery = true;
        order.codAccounting.collectedAmountPaise = toPaise(amount ?? order.pricing?.total ?? 0);
        order.codAccounting.collectedAt = new Date();
        order.codAccounting.reconciledBy = adminEmail;
        if (notes) order.codAccounting.notes = notes;
        order.timeline.push({
            status: "COD Cash Collection Confirmed",
            description: `Cash collection of ₹${toRupees(order.codAccounting.collectedAmountPaise)} confirmed by ${adminEmail}.${notes ? " Notes: " + notes : ""}`,
            date: new Date(),
        });
    } else if (action === "confirm_remittance") {
        const remittedPaise = amount !== undefined ? toPaise(amount) : order.codAccounting.collectedAmountPaise;
        if (remittedPaise !== order.codAccounting.collectedAmountPaise)
            throw new AppError("Remittance differs from collection. Record a discrepancy for review.", 409);
        order.codAccounting.remittanceStatus = "remitted";
        order.codAccounting.remittedAmountPaise = remittedPaise;
        order.codAccounting.remittedAt = new Date();
        order.codAccounting.utr = utr ? String(utr).trim() : undefined;
        order.codAccounting.reconciledBy = adminEmail;
        if (notes) order.codAccounting.notes = notes;
        // Bank funds are verified received: mark payment paid
        order.payment.status = "paid";
        order.payment.amountPaid = remittedPaise;
        order.timeline.push({
            status: "COD Remittance Confirmed",
            description: `Courier remittance of ₹${toRupees(remittedPaise)} verified in bank by ${adminEmail}.${utr ? " UTR: " + utr : ""}${notes ? " Notes: " + notes : ""}`,
            date: new Date(),
        });
    } else if (action === "record_discrepancy") {
        if (!discrepancyReason) {
            throw new AppError("A reason is required when recording a remittance discrepancy.", 400);
        }
        order.codAccounting.remittanceStatus = "discrepancy";
        order.codAccounting.discrepancyReason = String(discrepancyReason).trim();
        order.codAccounting.reconciledBy = adminEmail;
        if (notes) order.codAccounting.notes = notes;
        order.timeline.push({
            status: "COD Remittance Discrepancy",
            description: `Discrepancy recorded by ${adminEmail}: ${discrepancyReason}`,
            date: new Date(),
        });
    }

    await order.save();
    res.status(200).json({
        success: true,
        message: `COD order reconciled (${action}).`,
        order,
    });
});

/**
 * POST /api/order/admin/:id/confirm-return
 * Explicit audited physical return receipt confirmation.
 * Restores product stock exactly once if restock is true.
 */
const confirmReturnOrder = asyncHandler(async (req, res) => {
    const { restock = true, condition = "intact", notes } = req.body || {};
    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);

    verifyAdminStore(req, order);
    const result = await confirmPhysicalReturn(order._id, {
        storeId: order.storeId, restock, condition,
        description: "Physical return verified by admin. " + String(notes || "").slice(0, 500),
    });
    const fresh = await Order.findOne({_id:order._id,storeId:order.storeId});
    res.status(200).json({
        success: true, stockRestored: !!fresh.returnInfo.stockRestored,
        alreadyRestored: !!result.alreadyRestored, alreadyConfirmed: !!result.alreadyConfirmed,
        message: result.alreadyConfirmed ? "Return already recorded. Inventory unchanged."
            : fresh.returnInfo.stockRestored ? "Return recorded and stock restored." : "Return recorded without restocking.",
        order: fresh,
    });
});

/**
 * POST /api/order/admin/:id/resolve-hold
 * Explicit administrative review and resolution for fulfillment holds.
 */
const resolveHoldOrder = asyncHandler(async (req, res) => {
    const { action = "clear_hold", notes } = req.body || {};
    const order = await Order.findById(req.params.id);
    if (!order) throw new AppError("Order not found", 404);

    verifyAdminStore(req, order);
    if (action === "retry_cancellation") {
        const queued = await Order.findOneAndUpdate({
            _id: order._id, storeId: order.storeId, "fulfillmentHold.active": true,
            "cancellation.status": "requested", "cancellation.resolvedAt": null,
            "cancellation.manualReview": true, "cancellation.retryAuthorized": { $ne: true },
            "cancellation.claimToken": null,
            status: { $nin: ["cancelled","returned","delivered","shipped","out_for_delivery","in_transit"] },
        }, {
            $set: {
                "cancellation.manualReview": false,
                "cancellation.retryAuthorized": true,
                "cancellation.nextAttemptAt": new Date(),
                "fulfillmentHold.reason": "Admin requested one cancellation retry.",
            },
            $push: { timeline: { status: "Cancellation review", description: "Admin authorized one further cancellation check.", date: new Date() } },
        }, { returnDocument: "after" });
        if (!queued) throw new AppError("Refresh this order before retrying cancellation.", 409);
        return res.json({ success: true, message: "One cancellation retry queued. The order remains on hold.", order: queued });
    }
    if (order.cancellation?.status === "requested" && !order.cancellation.resolvedAt)
        throw new AppError("Wait for courier confirmation or review the cancellation before clearing this hold.", 409);
    if (!["clear_hold", "cancel_order"].includes(action)) throw new AppError("Invalid hold action", 400);

    if (!order.fulfillmentHold?.active) {
        return res.status(200).json({ success: true, message: "No active hold on this order.", order });
    }

    const adminEmail = req.admin?.email || req.user?.email || "admin";

    if (action === "cancel_order") {
        const cancelResult = await processOrderCancellation(order._id, {
            reason: notes || "Cancelled by admin after fulfillment hold review",
            cancelledBy: "admin",
            actorId: req.user?._id || null,
        });
        return res.status(200).json({
            success: true,
            message: cancelResult.message, finalized: cancelResult.finalized,
            order: cancelResult.order,
        });
    }

    // Clear hold
    order.fulfillmentHold.active = false;
    order.fulfillmentHold.reallocationOutcome = "success";
    order.timeline.push({
        status: "Fulfillment Hold Resolved",
        description: `Hold cleared by ${adminEmail}.${notes ? " Notes: " + notes : ""}`,
        date: new Date(),
    });
    await order.save();

    res.status(200).json({
        success: true,
        message: "Fulfillment hold cleared successfully.",
        order,
    });
});

/**
 * POST /api/order/carrier-events
 * Inbound Shiprocket tracking webhook (fast path; tracking worker is recovery).
 * Auth via x-api-key middleware. Normalizes exactly once via syncOrderFromShipment.
 */
const handleShiprocketWebhook = asyncHandler(async (req, res) => {
    const payload = req.body || {};
    if (!payload || Object.keys(payload).length === 0) {
        return res.status(400).json({ success: false, message: "Empty webhook payload" });
    }

    const ignored = () => res.status(200).json({ success: true, matched: false });
    try {
        const ids = references(payload, true);
        const conditions = [];
        if (ids.awb) conditions.push({ "shiprocket.awbCode": ids.awb });
        if (ids.shiprocketOrderId) conditions.push({ "shiprocket.orderId": ids.shiprocketOrderId });
        if (ids.shipmentId) conditions.push({ "shiprocket.shipmentId": ids.shipmentId });
        if (ids.source) conditions.push({ orderId: ids.source });
        if (!conditions.length) return ignored();
        const matches = await Order.find({ $or: conditions }).limit(2);
        if (matches.length !== 1) return ignored();
        const applied = await commitTracking(matches[0], payload, true);
        return res.status(200).json({ success: true, matched: !!applied });
    } catch (e) {
        if (e.code === "CARRIER_CONFLICT" || e.code === 11000) return ignored();
        throw e;
    }
});

/**
 * POST /api/order/abandon-checkout
 * Explicitly cancel and release an unpaid checkout attempt cleanly.
 */
const abandonCheckout = asyncHandler(async (req, res) => {
    const { orderId } = req.body || {};
    if (!orderId || !isPlainString(orderId)) {
        throw new AppError("A valid order ID is required.", 400);
    }

    const order = await resolveOwnedOrder(orderId, req);

    if (order.payment?.method === "cod" || !["pending","failed"].includes(order.payment?.status)) {
        throw new AppError("Only an unpaid prepaid checkout may be discarded.", 400);
    }
    if (order.status === "cancelled" || order.cancellation?.status === "completed") {
        if (!order.resourcesReleased && order.reservation?.state !== "released") {
            return res.status(503).json({success:false, code:"RELEASE_PENDING", message:"Inventory release is pending. Please retry."});
        }
        return res.status(200).json({success:true, finalized:true, alreadyCancelled:true, orderId:order.orderId});
    }
    if (!order.payment.razorpayOrderId) {
        return res.status(503).json({success:false, code:"GATEWAY_UNCERTAIN", message:"Payment initialization is unresolved. Please recheck."});
    }

    // Safety gateway check: if a gateway order exists, authoritatively verify before cancelling
    if (order.payment?.razorpayOrderId) {
        if (!razorpayInstance) {
            return res.status(503).json({
                success: false,
                code: "GATEWAY_UNAVAILABLE",
                message: "Payment gateway is unavailable to verify payment status. Order cancellation paused to protect inventory.",
                orderId: order.orderId,
            });
        }
        try {
            const rec = await reconcileOrderPayments(razorpayInstance, order.payment.razorpayOrderId, {
                expectedAmountPaise: toPaise(order.pricing.total),
            });
            if (rec.outcome === RZP_OUTCOME.CAPTURED_VALID || rec.outcome === RZP_OUTCOME.IN_PROGRESS) {
                return res.status(409).json({
                    success: false,
                    code: "PAYMENT_CAPTURED",
                    message: "A payment was captured or is in progress for this order. It cannot be cancelled as unpaid.",
                    orderId: order.orderId,
                });
            }
            if (rec.outcome === RZP_OUTCOME.MISMATCH) {
                return res.status(409).json({
                    success: false,
                    code: "PAYMENT_HELD",
                    message: "A payment with amount discrepancy was detected on the gateway. Order cancellation is paused for review.",
                    orderId: order.orderId,
                });
            }
            if (rec.outcome === RZP_OUTCOME.UNKNOWN) {
                return res.status(503).json({
                    success: false,
                    code: "GATEWAY_UNCERTAIN",
                    message: `Unable to verify gateway payment status (${rec.reason || "unknown"}). Order cancellation is paused to protect against duplicate charges or inventory errors.`,
                    orderId: order.orderId,
                });
            }
            // Only RZP_OUTCOME.NO_CAPTURED proceeds to cancellation
        } catch (gwErr) {
            console.error(`[Abandon] Gateway check failed for ${order.orderId}:`, gwErr.message);
            return res.status(503).json({
                success: false,
                code: "GATEWAY_ERROR",
                message: "Unable to connect to payment gateway to verify status. Order cancellation paused to protect inventory.",
                orderId: order.orderId,
            });
        }
    }

    // Only the same unpaid, undispatched checkout may transition. A capture,
    // claim or fulfillment transition since the gateway read invalidates this attempt.
    const now = new Date();
    const closed = await Order.updateOne({
        _id: order._id, storeId: order.storeId, user: req.user?._id || null,
        isGuest: !req.user, status: "placed", "cancellation.status": "none",
        "payment.method": { $ne: "cod" }, "payment.status": { $in: ["pending", "failed"] },
        "payment.razorpayOrderId": order.payment.razorpayOrderId,
        "shiprocket.orderId": null, "fulfillmentHold.active": { $ne: true },
        "reservation.state": { $in: ["held", "release_requested", "released"] },
    }, {
        $set: {
            status:"cancelled", "payment.status":"failed", "gatewayInit.nextAttemptAt":null,
            "cancellation.status":"completed", "cancellation.requestedBy":"customer",
            "cancellation.requestedAt":now, "cancellation.resolvedAt":now,
            "cancellation.reason":"Unpaid checkout discarded", "cancellation.courierOutcome":"not_needed",
            ...(order.reservation?.state === "released" ? {} : {
                "reservation.retryable":true, "reservation.nextAttemptAt":now,
            }),
        },
        $push: {timeline:{status:"Checkout cancelled",description:"Unpaid checkout discarded",date:now}},
    });
    if (!closed.modifiedCount) {
        return res.status(409).json({success:false,code:"CHECKOUT_CHANGED",message:"Order changed. Check payment status again."});
    }
    const result = await releaseReservation(order._id, { reason:"cancelled" });
    if (!result.released && result.reason !== "already_released") {
        return res.status(503).json({success:false,code:"RELEASE_PENDING",message:"Inventory release is pending. Please retry."});
    }
    res.status(200).json({success:true,finalized:true,orderId:order.orderId,message:"Unpaid checkout cancelled."});
});

/**
 * POST /api/order/claim — Authenticated customer claims an unowned guest order.
 * Allows an authenticated customer to explicitly link an unowned guest order to their account.
 * Security requirements:
 *   - Must be authenticated (enforced by `protect` middleware).
 *   - Store isolation: The order must belong to the authenticated user's store context.
 *   - Ownership proof: A valid checkout capability token is strictly required. Matching email alone is NEVER authorized.
 *   - Concurrency safety: Uses an atomic conditional update so concurrent requests cannot double-claim.
 */
const claimGuestOrder = asyncHandler(async (req, res) => {
    const { orderId, checkoutToken } = req.body || {};
    if (!orderId || typeof orderId !== "string" || !orderId.trim()) {
        throw new AppError("Order ID is required to claim an order.", 400);
    }
    if (!checkoutToken || !isPlainString(checkoutToken)) {
        throw new AppError("A valid checkout token is required to claim this order.", 400);
    }

    const verifiedStoreId = requestStoreId(req);
    const cleanOrderId = orderId.trim().toUpperCase();
    const cleanToken = checkoutToken.trim();

    // 1. Find the order in the current verified store context
    const order = await Order.findOne({ orderId: cleanOrderId, storeId: verifiedStoreId });
    if (!order) {
        throw new AppError("Order not found.", 404);
    }

    // 2. If already owned by this exact user, return success idempotently
    if (order.user && String(order.user) === String(req.user._id)) {
        return res.status(200).json({
            success: true,
            message: "Order is already linked to your account.",
            orderId: order.orderId,
        });
    }

    // 3. If already owned by another user, reject
    if (order.user && String(order.user) !== String(req.user._id)) {
        throw new AppError("This order is already claimed by another account.", 403);
    }

    // 4. Verify checkout capability token (cryptographic hash comparison)
    const tokenHash = hashToken(cleanToken);
    if (order.isGuest !== true || !order.payment?.checkoutTokenHash || !safeCompare(tokenHash, order.payment.checkoutTokenHash)) {
        throw new AppError("Invalid checkout capability token.", 403);
    }

    // 5. Atomic conditional update: atomically ensure user is still unclaimed (null/undefined)
    // and transfer ownership to req.user._id
    const claimedOrder = await Order.findOneAndUpdate(
        {
            _id: order._id,
            storeId: verifiedStoreId,
            user: null,
            isGuest: true,
            "payment.checkoutTokenHash": tokenHash,
        },
        {
            $set: {
                user: req.user._id,
                isGuest: false,
                cartSettled: true,
            },
            $unset: { "payment.checkoutTokenHash": 1 },
        },
        { returnDocument: "after" }
    );

    if (!claimedOrder) {
        throw new AppError("Order claim failed: this order has already been claimed by another account.", 409);
    }

    res.status(200).json({
        success: true,
        message: "Order successfully claimed and linked to your account.",
        orderId: claimedOrder.orderId,
    });
});

export default {
    createOrder,
    getUserOrders,
    getOrderById,
    trackOrder,
    trackOrderPublic,
    claimGuestOrder,
    getAllOrders,
    updateOrderStatus,
    cancelOrder,
    cancelUserOrder,
    abandonCheckout,
    adminRefundOrder,
    adminPushToShiprocket,


    verifyPayment,
    handleRazorpayWebhook,
    checkDeliveryServiceability,
    codReconcileOrder,
    confirmReturnOrder,
    resolveHoldOrder,
    handleShiprocketWebhook,
};

// Shared with the reservation sweeper (internal job, no public HTTP surface).
// Only the webhook-specific entity parser + a couple of thin wrappers live here;
// payment/inventory/fulfillment/refund transitions come from the shared services.
export const __lifecycle = {
    releaseOrderResources,
    processWebhookEventDoc,
    settleCartAfterPayment,
    fulfillPaidOrder,
    pushToShiprocket,
    RESERVATION_WINDOW_MS,
};

// Test-only surface: side-effect-free pure helpers so the node:test suite can
// assert money/tracking/webhook/entity logic without a DB, gateway or network.
// This is a module export, NOT an HTTP route — it adds no public API surface.
export const __test = {
    mapShipmentStatus,
    normalizeTrackingResult,
    sanitizeTrackingForPublic,
    eventEntity,
    STATUS_RANK,
    isPlainString,
    RESERVATION_WINDOW_MS,
    // Checkout pre-flight contract: collection creation is fatal, index building
    // is not. Asserted in tests/core-logic.test.js with fake models (no DB).
    prepareCollection,
    CHECKOUT_COLLECTION_MODELS,
    buildCheckoutOrderResponse,
    buildCustomerOrderSummary,
    decidePaymentReconciliationOutcome,
};
