import nodemailer from "nodemailer";
import dns from "dns";
import { formatPaiseAsINR, toPaise } from "../utils/security.js";
import { getStoreConfig } from "../config/stores.js";
import { readFileSync } from "node:fs";

function orderRecipient(order) {
    const address = order.notificationEmail || (!order.user ? order.shippingAddress?.email : null);
    if (typeof address !== "string" || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(address)) {
        throw Object.assign(new Error("Missing or ambiguous order notification address"), { permanent: true });
    }
    return address;
}

function trackingLink(store, order) {
    const url = new URL("/track-order", store.frontendUrl);
    url.searchParams.set("orderId", order.orderId);
    return escapeHtml(url.href);
}

// Embed the same storefront mark in offline invoices and email. No tracking pixel.
async function sendStoreMail(transporter, store, mail) {
    const cid = "logo@" + store.domain;
    const logo = { filename: store.logoFile, content: readFileSync(new URL("../assets/brands/" + store.logoFile, import.meta.url)), cid };
    const header = '<div style="text-align:center;padding:16px"><a href="' + store.frontendUrl +
        '"><img alt="' + escapeHtml(store.name) + '" src="cid:' + cid + '" width="148"></a></div>';
    const footer = '<p style="text-align:center;font:13px Arial;color:#465951">' +
        escapeHtml(store.name) + ' &middot; <a href="mailto:' + store.supportEmail + '">' +
        store.supportEmail + '</a> &middot; <a href="' + store.frontendUrl + '">' + store.domain + '</a></p>';
    const info = await transporter.sendMail({
        ...mail, replyTo:store.supportEmail, html:header + mail.html + footer,
        attachments:[...(mail.attachments || []),logo],
    });
    if (info.rejected?.length && !info.accepted?.length) throw Object.assign(new Error("SMTP rejected recipients"), { permanent:true });
    return info;
}

export async function sendRefundProcessedEmail(order, amountPaise) {
    const store = getStoreConfig(order.storeId);
    if (!Number.isSafeInteger(amountPaise) || amountPaise < 1) throw new Error("Missing verified refund amount");
    const amount = formatPaiseAsINR(amountPaise);
    const info = await sendStoreMail(getTransporter(), store, {
        from: '"' + store.name + '" <' + process.env.EMAIL_USER + '>',
        to: orderRecipient(order),
        subject: "Refund processed - " + order.orderId + " - " + store.name,
        html: '<div style="font:16px Arial;max-width:580px;margin:auto"><h2>Refund processed</h2>' +
            '<p>The payment provider confirmed a refund of ₹' + amount + ' for order <b>' +
            escapeHtml(order.orderId) + '</b>. Your bank may take additional time to show the credit.</p>' +
            '<p><a href="' + trackingLink(store,order) + '">View order status</a></p></div>',
    });
    return {status:"sent",messageId:info.messageId};
}


// Force Node.js to prefer IPv4 DNS resolution globally. This completely eliminates ENETUNREACH 
// errors when attempting to connect to Google SMTP servers in IPv6-unsupported container networks (like Render).
dns.setDefaultResultOrder("ipv4first");

/**
 * HTML Escaper to prevent HTML injection / XSS in email templates
 */
export const escapeHtml = (str) => {
    if (str === null || str === undefined) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
};

/**
 * Configure / Reuse Nodemailer transporter
 */
let cachedTransporter = null;
export const setTransporterForTest = (t) => { cachedTransporter = t; };

export const getTransporter = () => {
    if (cachedTransporter) return cachedTransporter;

    // Return standard secure SMTP transporter (IPv4 enforced, secure TLS)
    cachedTransporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || "smtp.gmail.com",
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === "true", // true for 465, false for 587
        family: 4,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS,
        },
        tls: {
            minVersion: "TLSv1.2",
            // rejectUnauthorized is left to secure default (true) — NEVER false
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000,
    });

    return cachedTransporter;
};

/**
 * Set custom transporter (useful for testing with nodemailer-mock or in-memory transport)
 */
export const setTransporter = (t) => {
    cachedTransporter = t;
};

/**
 * Format currency
 */
const formatCurrency = (amount) => `Rs. ${(Number(amount) || 0).toLocaleString("en-IN")}`;

/**
 * Send Order Confirmation Email with PDF attached (if valid)
 * @param {Object} order - The DB order object
 * @param {Buffer} pdfBuffer - The generated PDF buffer (optional)
 */
export const sendOrderConfirmationEmail = async (order, pdfBuffer) => {
    try {
        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            const msg = "[Email] Critical configuration error: EMAIL_USER or EMAIL_PASS not set in environment variables";
            console.error(msg);
            throw Object.assign(new Error(msg), { permanent: true });
        }

        const transporter = getTransporter();

        const hasValidPdf = pdfBuffer && Buffer.isBuffer(pdfBuffer) && pdfBuffer.length > 0;
        const store = getStoreConfig(order?.storeId);
        const storeUrl = store.frontendUrl;
        const storeName = store.name;
        const brandTitle = store.name;

        const safeFirstName = escapeHtml(order.shippingAddress?.firstName || "Customer");
        const safeLastName = escapeHtml(order.shippingAddress?.lastName || "");
        const safeOrderId = escapeHtml(order.orderId || "");
        const safeEmail = orderRecipient(order);
        const safeAddress = escapeHtml(order.shippingAddress?.address || "");
        const safeCity = escapeHtml(order.shippingAddress?.city || "");
        const safeState = escapeHtml(order.shippingAddress?.state || "");
        const safePincode = escapeHtml(order.shippingAddress?.pincode || "");
        const safePhone = escapeHtml(order.shippingAddress?.phone || "");

        const itemsHtml = (order.items || [])
            .map(
                (item) => `
                <tr>
                    <td style="padding: 10px; border-bottom: 1px solid #eee;">${escapeHtml(item.name)}</td>
                    <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: center;">${Number(item.quantity) || 1}</td>
                    <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">${formatCurrency((item.price || 0) * (item.quantity || 1))}</td>
                </tr>
            `
            )
            .join("");

        const subtotal = order.pricing?.subtotal || 0;
        const shipping = order.pricing?.shipping || 0;
        const discount = order.pricing?.discount || 0;
        const total = order.pricing?.total || 0;

        const attachments = [];
        if (hasValidPdf) {
            attachments.push({
                filename: store.invoicePrefix + "-" + order.orderId + ".pdf",
                content: pdfBuffer,
            });
        }

        const invoiceNote = hasValidPdf
            ? `<p style="margin-top: 30px; font-size: 14px; color: #666;">Please find your detailed invoice attached to this email.</p>`
            : `<p style="margin-top: 30px; font-size: 14px; color: #666;">Please contact our support team if you need an invoice copy.</p>`;

        const mailOptions = {
            from: `"${storeName}" <${process.env.EMAIL_USER}>`,
            to: safeEmail,
            subject: `Order Confirmation - ${safeOrderId} — ${storeName}`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
                    <div style="text-align: center; padding: 20px 0;">
                        <h1 style="color: #8B7355; margin: 0;">${escapeHtml(brandTitle)}</h1>
                    </div>
                    
                    <div style="padding: 20px; background-color: #f9f9f9; border-radius: 5px;">
                        <h2 style="margin-top: 0;">Thank you for your order!</h2>
                        <p>Hi ${safeFirstName},</p>
                        <p>We've received your order <strong>${safeOrderId}</strong> and are getting it ready for shipment.</p>
                        
                        <h3 style="margin-top: 30px;">Order Summary</h3>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                            <thead>
                                <tr style="background-color: #eee;">
                                    <th style="padding: 10px; text-align: left;">Item</th>
                                    <th style="padding: 10px; text-align: center;">Qty</th>
                                    <th style="padding: 10px; text-align: right;">Total</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${itemsHtml}
                            </tbody>
                            <tfoot>
                                <tr>
                                    <td colspan="2" style="padding: 10px; text-align: right; font-weight: bold;">Subtotal:</td>
                                    <td style="padding: 10px; text-align: right;">${formatCurrency(subtotal)}</td>
                                </tr>
                                <tr>
                                    <td colspan="2" style="padding: 10px; text-align: right; font-weight: bold;">Shipping:</td>
                                    <td style="padding: 10px; text-align: right;">${formatCurrency(shipping)}</td>
                                </tr>
                                ${discount > 0 ? `
                                <tr>
                                    <td colspan="2" style="padding: 10px; text-align: right; font-weight: bold; color: green;">Discount:</td>
                                    <td style="padding: 10px; text-align: right; color: green;">-${formatCurrency(discount)}</td>
                                </tr>
                                ` : ""}
                                <tr>
                                    <td colspan="2" style="padding: 10px; text-align: right; font-weight: bold; font-size: 16px;">Total:</td>
                                    <td style="padding: 10px; text-align: right; font-weight: bold; font-size: 16px;">${formatCurrency(total)}</td>
                                </tr>
                            </tfoot>
                        </table>
                        
                        <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #ddd;">
                            <h3>Shipping Address</h3>
                            <p style="margin: 0;">${safeFirstName} ${safeLastName}</p>
                            <p style="margin: 0;">${safeAddress}</p>
                            <p style="margin: 0;">${safeCity}, ${safeState} ${safePincode}</p>
                            <p style="margin: 0;">Phone: ${safePhone}</p>
                        </div>
                        
                        ${invoiceNote}

                        <div style="text-align: center; margin: 35px 0 15px;">
                            <a href="${trackingLink(store, order)}" style="background-color: #8B7355; color: #ffffff; padding: 14px 28px; text-decoration: none; font-size: 14px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; border-radius: 4px; display: inline-block;">
                                Track Your Order
                            </a>
                            <p style="margin-top: 10px; font-size: 12px; color: #777;">
                                Enter the email that received this message to see tracking updates.
                            </p>
                        </div>
                    </div>
                </div>
            `,
            attachments,
        };

        const info = await sendStoreMail(transporter, store, mailOptions);
        if (info.rejected && info.rejected.length > 0 && (!info.accepted || info.accepted.length === 0)) {
            throw Object.assign(new Error(`SMTP rejected all recipients: ${info.rejected.join(", ")}`), { permanent: true });
        }

        console.log(`[Email] Order confirmation sent successfully: ${info.messageId}`);
        return { status: "sent", messageId: info.messageId, accepted: info.accepted };
    } catch (err) {
        console.error("[Email Error] Critical failure sending order confirmation:", {
            message: err.message,
            code: err.code,
        });
        throw err;
    }
};

/**
 * Verify connectivity (diagnostic tool, does not guarantee delivery)
 */
export const verifyEmailConfig = async () => {
    try {
        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            console.warn("[Email] EMAIL_USER/EMAIL_PASS not configured — SMTP disabled");
            return false;
        }
        const transporter = getTransporter();
        console.log("[Email] Verifying configuration on startup...");
        await transporter.verify();
        console.log("[Email] ✅ Configuration verified — Service is ready");
        return true;
    } catch (err) {
        console.error("[Email Error] ❌ Verification failed on startup:", err.message);
        return false;
    }
};

/**
 * Send Shipping Update Email
 * @param {Object} order - The DB order object
 * @param {String} status - The new status (shipped, in_transit, etc)
 */
export const sendShippingUpdateEmail = async (order, status) => {
    if (status === "cancelled") {
        return sendOrderCancelledEmail(order);
    }

    if (status !== "in_transit" && status !== "shipped" && status !== "out_for_delivery" && status !== "delivered") {
        return { status: "skipped", reason: "status_not_emailed" };
    }

    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        throw Object.assign(new Error("[Email] EMAIL_USER/EMAIL_PASS not set — cannot send shipping update"), { permanent: true });
    }

    let statusMessage = "";
    let subject = "";

    const safeOrderId = escapeHtml(order.orderId || "");
    const safeFirstName = escapeHtml(order.shippingAddress?.firstName || "Customer");
    const safeAwb = escapeHtml(order.shiprocket?.awbCode || "");
    const safeCourier = escapeHtml(order.shiprocket?.courierName || "Assigned Courier");

    const store = getStoreConfig(order?.storeId);
    const storeUrl = store.frontendUrl;
    const storeName = store.name;
    const brandTitle = store.name;

    if (status === "in_transit") {
        subject = "Your order " + order.orderId + " is in transit - " + storeName;
        statusMessage = "Your parcel is on its way. Check tracking for the latest scan.";
    } else if (status === "shipped") {
        subject = `Your Order ${order.orderId} has Shipped! — ${storeName}`;
        statusMessage = "Good news! Your order has been packed and handed over to our delivery partner.";
    } else if (status === "out_for_delivery") {
        subject = `Your Order ${order.orderId} is Out for Delivery! — ${storeName}`;
        statusMessage = "Your order is out for delivery and should arrive today.";
    } else {
        subject = `Your Order ${order.orderId} has been Delivered — ${storeName}`;
        statusMessage = "Your order has been successfully delivered. We hope you love your purchase!";
    }

    const transporter = getTransporter();

    const mailOptions = {
        from: `"${storeName}" <${process.env.EMAIL_USER}>`,
        to: orderRecipient(order),
        subject: subject,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
                <div style="text-align: center; padding: 20px 0;">
                    <h1 style="color: #8B7355; margin: 0;">${escapeHtml(brandTitle)}</h1>
                </div>
                
                <div style="padding: 20px; background-color: #f9f9f9; border-radius: 5px;">
                    <h2 style="margin-top: 0;">Tracking Update</h2>
                    <p>Hi ${safeFirstName},</p>
                    <p>${escapeHtml(statusMessage)}</p>
                    
                    <div style="margin: 30px 0; padding: 20px; background-color: #fff; border: 1px solid #ddd; border-radius: 5px; text-align: center;">
                        <h3 style="margin-top: 0; color: #555;">Order Details</h3>
                        <p style="font-size: 18px; font-weight: bold; margin: 10px 0;">${safeOrderId}</p>
                        
                        ${safeAwb ? `
                            <p style="margin: 10px 0;">Tracking Number / AWB:</p>
                            <p style="font-family: monospace; font-size: 16px; background-color: #eee; padding: 5px; display: inline-block;">${safeAwb}</p>
                            <p style="margin-top: 5px; font-size: 14px; color: #666;">Courier: ${safeCourier}</p>
                        ` : ""}
                    </div>
                    
                    <p style="margin-bottom: 20px;">Use this email address and your order number to check delivery updates.</p>
                    <div style="text-align: center; margin: 25px 0 15px;">
                        <a href="${trackingLink(store, order)}" style="background-color: #8B7355; color: #ffffff; padding: 12px 26px; text-decoration: none; font-size: 13px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; border-radius: 4px; display: inline-block;">
                            Track Your Order
                        </a>
                    </div>
                </div>
            </div>
        `,
    };

    try {
        const info = await sendStoreMail(transporter, store, mailOptions);
        if (info.rejected && info.rejected.length > 0 && (!info.accepted || info.accepted.length === 0)) {
            throw Object.assign(new Error(`SMTP rejected all recipients: ${info.rejected.join(", ")}`), { permanent: true });
        }
        console.log(`[Email] Shipping update (${status}) sent: ${info.messageId}`);
        return { status: "sent", messageId: info.messageId, accepted: info.accepted };
    } catch (err) {
        console.error("[Email Error] Failed to send shipping update:", err.message);
        throw err;
    }
};

/**
 * Send Order Cancelled Email
 * @param {Object} order - The DB order object
 */
export const sendOrderCancelledEmail = async (order) => {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        throw Object.assign(new Error("[Email] EMAIL_USER/EMAIL_PASS not set — cannot send cancellation email"), { permanent: true });
    }

    const recipientEmail = orderRecipient(order);
    if (!recipientEmail) {
        console.warn(`[Email] Skipping cancellation email for order ${order.orderId}: no recipient email address`);
        return { status: "skipped", reason: "no_recipient_email" };
    }

    const safeOrderId = escapeHtml(order.orderId || "");
    const safeFirstName = escapeHtml(order.shippingAddress?.firstName || "Customer");
    const safeReason = escapeHtml(order.cancellation?.reason || "Cancelled as requested");

    const store = getStoreConfig(order?.storeId);
    const storeUrl = store.frontendUrl;
    const storeName = store.name;
    const brandTitle = store.name;

    const isPaid = (order.payment?.method !== "cod") && (order.payment?.status === "paid" || order.payment?.status === "refunded" || (order.payment?.amountPaid > 0));
    
    // Strict money conversion with lifecycle semantics — NO heuristics:
    let refundPaise = 0;
    if (order.refund?.amountPaise !== undefined && order.refund?.amountPaise !== null && order.refund?.amountPaise > 0) {
        refundPaise = Number(order.refund.amountPaise);
    } else if (order.refund?.requestedAmountPaise !== undefined && order.refund?.requestedAmountPaise !== null && order.refund?.requestedAmountPaise > 0) {
        refundPaise = Number(order.refund.requestedAmountPaise);
    } else if (order.payment?.refundedAmount !== undefined && order.payment?.refundedAmount !== null && order.payment?.refundedAmount > 0) {
        refundPaise = Number(order.payment.refundedAmount);
    } else if (isPaid && (order.cancellation?.status === "completed" || order.status === "cancelled")) {
        refundPaise = Number(order.payment?.amountPaid || toPaise(order.pricing?.total || 0));
    }

    const refundFormatted = formatPaiseAsINR(refundPaise);
    const refundMessage = order.refund?.status === "processed" && order.refund?.finalized
        ? "Refund of ₹" + refundFormatted + " has been processed."
        : order.refund?.status === "pending"
          ? "Refund of ₹" + refundFormatted + " has been initiated to your original payment method."
          : "Your payment needs a refund status check. We will email you once the provider confirms the refund.";

    const transporter = getTransporter();

    const mailOptions = {
        from: `"${storeName}" <${process.env.EMAIL_USER}>`,
        to: recipientEmail,
        subject: `Your Order ${safeOrderId} has been Cancelled — ${storeName}`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
                <div style="text-align: center; padding: 24px 0 16px;">
                    <h1 style="color: #8B7355; margin: 0; font-size: 26px; letter-spacing: 1px;">${escapeHtml(brandTitle)}</h1>
                </div>
                
                <div style="padding: 24px; background-color: #fdfaf6; border-radius: 8px; border: 1px solid #e8dfd5;">
                    <h2 style="margin-top: 0; color: #8B7355; font-size: 20px;">Order Cancellation Notice</h2>
                    <p style="font-size: 15px; line-height: 1.5;">Hi ${safeFirstName},</p>
                    <p style="font-size: 15px; line-height: 1.5; color: #444;">
                        Your order <strong>${safeOrderId}</strong> has been cancelled.
                    </p>
                    
                    <div style="margin: 20px 0; padding: 18px; background-color: #ffffff; border: 1px solid #ebd8c8; border-radius: 6px;">
                        <p style="margin: 0 0 10px 0; font-size: 14px; color: #555;">
                            <strong>Order Number:</strong> ${safeOrderId}
                        </p>
                        <p style="margin: 0 0 10px 0; font-size: 14px; color: #555;">
                            <strong>Reason for Cancellation:</strong> ${safeReason}
                        </p>
                        ${isPaid && refundPaise > 0 ? `
                            <div style="margin-top: 12px; padding: 10px; background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 4px;">
                                <p style="margin: 0; font-size: 14px; color: #166534; font-weight: 500;">
                                    ${refundMessage}
                                </p>
                            </div>
                        ` : order.payment?.method === "cod" ? `
                            <p style="margin: 0; font-size: 14px; color: #666;">
                                <strong>Payment Method:</strong> Cash on Delivery (no payment was collected).
                            </p>
                        ` : `
                            <p style="margin: 0; font-size: 14px; color: #666;">
                                <strong>Payment Method:</strong> Online Payment (no amount was charged).
                            </p>
                        `}
                    </div>

                    <p style="font-size: 14px; color: #666; margin-bottom: 24px; line-height: 1.5;">
                        If you have any questions or this cancellation was made in error, please reply to this email or reach out to our support team.
                    </p>
                    
                    <div style="text-align: center; margin: 25px 0 10px;">
                        <a href="${storeUrl}/" style="background-color: #8B7355; color: #ffffff; padding: 12px 28px; text-decoration: none; font-size: 13px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; border-radius: 4px; display: inline-block;">
                            Continue Shopping
                        </a>
                    </div>
                </div>
                
                <div style="text-align: center; padding: 16px 0; font-size: 12px; color: #999;">
                    © ${new Date().getFullYear()} MS Handloom. All rights reserved.
                </div>
            </div>
        `,
    };

    try {
        const info = await sendStoreMail(transporter, store, mailOptions);
        if (info.rejected && info.rejected.length > 0 && (!info.accepted || info.accepted.length === 0)) {
            throw Object.assign(new Error(`SMTP rejected all recipients: ${info.rejected.join(", ")}`), { permanent: true });
        }
        console.log(`[Email] Cancellation email sent for order ${safeOrderId}: ${info.messageId}`);
        return { status: "sent", messageId: info.messageId, accepted: info.accepted };
    } catch (err) {
        console.error("[Email Error] Failed to send cancellation email:", err.message);
        throw err;
    }
};

/**
 * Send Admin Verification OTP Email
 * @param {String} email - Admin email address
 * @param {String} otp - 6-digit OTP code
 */
export const sendAdminOTPEmail = async (email, otp) => {
    try {
        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            const msg = "[Email] Critical configuration error: EMAIL_USER or EMAIL_PASS not set in environment variables";
            console.error(msg);
            throw new Error(msg);
        }

        const transporter = getTransporter();
        const safeOtp = escapeHtml(otp);
        const mailOptions = {
            from: `"Ms Handloom Admin" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: `Admin Verification Code — Ms Handloom`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #e5ded6; border-radius: 8px; color: #333;">
                    <div style="text-align: center; border-bottom: 2px solid #8B7355; padding-bottom: 15px; margin-bottom: 20px;">
                        <h1 style="color: #8B7355; margin: 0; font-family: 'Playfair Display', serif; letter-spacing: 2px;">MS HANDLOOM</h1>
                        <p style="margin: 5px 0 0 0; text-transform: uppercase; font-size: 11px; letter-spacing: 1px; color: #888;">Administrative Control Center</p>
                    </div>
                    
                    <div style="padding: 10px 0;">
                        <h2 style="margin-top: 0; color: #444; font-size: 18px;">Admin OTP Verification</h2>
                        <p style="line-height: 1.5; color: #555;">You are attempting to log into the administrative control panel. Use the verification code below to authorize your session.</p>
                        
                        <div style="background-color: #fcfbfa; border: 1px dashed #c4a77d; border-radius: 6px; padding: 20px; text-align: center; margin: 25px 0;">
                            <span style="font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #8B7355;">${safeOtp}</span>
                        </div>
                        
                        <p style="font-size: 13px; color: #666; line-height: 1.5; background-color: #f7f7f7; padding: 10px; border-radius: 4px;">
                            <strong>Security Notice:</strong> This code is valid for exactly <strong>5 minutes</strong> and can only be used once. If you did not initiate this request, please ignore this email.
                        </p>
                    </div>
                </div>
            `,
        };

        const info = await transporter.sendMail(mailOptions);
        console.log(`[Email] Admin OTP sent successfully to ${email}: ${info.messageId}`);
        return true;
    } catch (err) {
        console.error("[Email Error] Failed to send admin OTP email:", err.message);
        throw err;
    }
};

/**
 * Send Password Reset OTP Email
 * @param {String} email - User's email address
 * @param {String} otp - 6-digit OTP code
 * @param {String} storeId - Target store ID
 */
export const sendPasswordResetOTPEmail = async (email, otp, storeId) => {
    try {
        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            const msg = "[Email] Critical configuration error: EMAIL_USER or EMAIL_PASS not set";
            console.error(msg);
            throw new Error(msg);
        }

        const store = getStoreConfig(storeId);
        const storeName = store.name;
        const brandTitle = store.name;

        const transporter = getTransporter();
        const safeOtp = escapeHtml(otp);
        const mailOptions = {
            from: `"${storeName}" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: `Password Reset Verification Code — ${storeName}`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #e5ded6; border-radius: 8px; color: #333;">
                    <div style="text-align: center; border-bottom: 2px solid #8B7355; padding-bottom: 15px; margin-bottom: 20px;">
                        <h1 style="color: #8B7355; margin: 0; font-family: 'Playfair Display', serif; letter-spacing: 2px;">${escapeHtml(brandTitle)}</h1>
                    </div>
                    
                    <div style="padding: 10px 0;">
                        <h2 style="margin-top: 0; color: #444; font-size: 18px;">Password Reset Request</h2>
                        <p style="line-height: 1.5; color: #555;">We received a request to reset your password. Use the verification code below to proceed.</p>
                        
                        <div style="background-color: #fcfbfa; border: 1px dashed #c4a77d; border-radius: 6px; padding: 20px; text-align: center; margin: 25px 0;">
                            <span style="font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #8B7355;">${safeOtp}</span>
                        </div>
                    </div>
                </div>
            `,
        };

        const info = await sendStoreMail(transporter, store, mailOptions);
        console.log(`[Email] Password Reset OTP sent successfully to ${email}: ${info.messageId}`);
        return true;
    } catch (err) {
        console.error("[Email Error] Failed to send password reset OTP email:", err.message);
        throw err;
    }
};

/**
 * Send New Order Notification to Admin
 * @param {Object} order - The DB order object
 */
export const sendAdminOrderNotificationEmail = async (order) => {
    try {
        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            throw Object.assign(new Error("[Email] EMAIL_USER/EMAIL_PASS not set — cannot send admin notification"), { permanent: true });
        }

        const adminEmails = process.env.ADMIN_EMAILS || process.env.EMAIL_USER;
        if (!adminEmails) {
            throw Object.assign(new Error("[Email] No admin recipient configured (ADMIN_EMAILS/EMAIL_USER)"), { permanent: true });
        }

        const transporter = getTransporter();

        const safeOrderId = escapeHtml(order.orderId || "");
        const safeCustName = escapeHtml(`${order.shippingAddress?.firstName || ""} ${order.shippingAddress?.lastName || ""}`.trim());
        const safeEmail = escapeHtml(order.shippingAddress?.email || "");
        const safePhone = escapeHtml(order.shippingAddress?.phone || "");
        const safeMethod = escapeHtml(order.payment?.method?.toUpperCase() || "COD");
        const safeAddress = escapeHtml(order.shippingAddress?.address || "");
        const safeCity = escapeHtml(order.shippingAddress?.city || "");
        const safeState = escapeHtml(order.shippingAddress?.state || "");
        const safePincode = escapeHtml(order.shippingAddress?.pincode || "");

        const itemsList = (order.items || [])
            .map((i) => `<li>${Number(i.quantity) || 1}x ${escapeHtml(i.name)} (SKU: ${escapeHtml(i.sku || "N/A")}) - ${formatCurrency((i.price || 0) * (i.quantity || 1))}</li>`)
            .join("");

        const store = getStoreConfig(order?.storeId);
        const storeName = store.name;

        const mailOptions = {
            from: `"${storeName} System" <${process.env.EMAIL_USER}>`,
            to: adminEmails,
            subject: `🎉 [${storeName}] NEW ORDER: ${safeOrderId} - ${formatCurrency(order.pricing?.total || 0)}`,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 8px;">
                    <div style="text-align: center; border-bottom: 2px solid #8B7355; padding-bottom: 15px; margin-bottom: 20px;">
                        <h1 style="color: #28a745; margin: 0; font-size: 24px;">New Order Received!</h1>
                    </div>
                    
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <tr><td style="padding: 5px 0;"><strong>Store:</strong></td><td><strong style="color: #8B7355;">${escapeHtml(storeName)}</strong> (${escapeHtml(store.id)})</td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Order ID:</strong></td><td>${safeOrderId}</td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Customer:</strong></td><td>${safeCustName}</td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Email:</strong></td><td>${safeEmail}</td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Phone:</strong></td><td>${safePhone}</td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Payment:</strong></td><td><span style="background: #e9ecef; padding: 3px 8px; border-radius: 4px; font-size: 12px; font-weight: bold;">${safeMethod}</span></td></tr>
                        <tr><td style="padding: 5px 0;"><strong>Total Value:</strong></td><td style="color: #28a745; font-weight: bold; font-size: 16px;">${formatCurrency(order.pricing?.total || 0)}</td></tr>
                    </table>
                    
                    <h3 style="border-bottom: 1px solid #ddd; padding-bottom: 5px;">Items Ordered</h3>
                    <ul style="padding-left: 20px; line-height: 1.6;">
                        ${itemsList}
                    </ul>
                    
                    <div style="margin-top: 25px; padding: 15px; background: #f9f9f9; border-left: 4px solid #8B7355; border-radius: 4px;">
                        <h4 style="margin-top: 0; margin-bottom: 10px; color: #555;">Shipping Destination:</h4>
                        <p style="margin:0; font-size: 14px; line-height: 1.5;">
                        ${safeAddress}<br>
                        ${safeCity}, ${safeState} - <strong>${safePincode}</strong>
                        </p>
                    </div>
                </div>
            `,
        };

        const info = await sendStoreMail(transporter, store, mailOptions);
        console.log(`[Email] Admin notification sent successfully: ${info.messageId}`);
        return { status: "sent", messageId: info.messageId, accepted: info.accepted };
    } catch (err) {
        console.error("[Email Error] Failed to send admin order notification:", err.message);
        throw err;
    }
};

export default {
    escapeHtml,
    sendRefundProcessedEmail,
    sendOrderConfirmationEmail,
    verifyEmailConfig,
    sendShippingUpdateEmail,
    sendOrderCancelledEmail,
    sendAdminOTPEmail,
    sendPasswordResetOTPEmail,
    sendAdminOrderNotificationEmail,
    getTransporter,
    setTransporter,
};
