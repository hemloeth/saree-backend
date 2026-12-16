import { VALID_STORE_IDS, toCanonicalStoreId } from "../config/stores.js";
import AppError from "../utils/AppError.js";

// A shared admin can select either store. Unmapped legacy rows require review.
export function reportingScope(raw) {
    const id = raw === undefined || raw === "all" ? "all" : toCanonicalStoreId(raw);
    if (!id) throw new AppError("Invalid store filter", 400);
    return { id, match: { storeId: id === "all" ? { $in: VALID_STORE_IDS } : id } };
}

export const rupees = paise => (paise ?? 0) / 100;
export const zone = "Asia/Kolkata";
const offset = 330 * 60000;
export function period(now, unit, delta = 0) {
    const local = new Date(now.getTime() + offset);
    const month = unit === "month";
    const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + (month ? delta : 0),
        month ? 1 : local.getUTCDate() + delta));
    return {
        start: new Date(date.getTime() - offset),
        key: date.toISOString().slice(0, month ? 7 : 10),
        name: date.toLocaleDateString("en-IN", { timeZone: "UTC", ...(month ? {month:"short"} : {weekday:"short"}) }),
    };
}

const isCod = { $eq: ["$payment.method","cod"] };
const isCaptured = { $and: [
    { $in: ["$payment.method", ["prepaid","upi","card","wallet"]] },
    { $in: ["$payment.status", ["paid","refunded"]] },
] };
const paidCod = { $and: [isCod, { $eq: ["$codAccounting.collectedAtDelivery",true] }] };
const cond = (test, yes, no = 0) => ({ $cond: [test, yes, no] });
const positive = key => ({ $gt: [{ $ifNull: [key,0] },0] });
const gross = { $round: [{ $multiply: [{ $ifNull:["$pricing.total",0] },100] },0] };

// Gateway and COD fields are already integer paise. Only pricing.total is INR.
// The cumulative refund amount takes priority over the last finalized refund.
export function amounts() {
    return [
        { $set: {
            grossPaise: cond({ $ne:["$status","cancelled"] }, gross),
            prepaidPaise: cond(isCaptured, { $ifNull:["$payment.amountPaid","$payment.amount",gross] }),
            codPaise: cond(paidCod, { $ifNull:["$codAccounting.collectedAmountPaise",0] }),
            refundPaise: cond(isCaptured, cond(positive("$payment.refundedAmount"), "$payment.refundedAmount",
                cond({ $and: [{ $eq:["$refund.status","processed"] }, { $eq:["$refund.finalized",true] }] },
                    { $ifNull:["$refund.amountPaise",0] }))),
            remittedPaise: cond({ $and:[paidCod,{ $eq:["$codAccounting.remittanceStatus","remitted"] }] },
                { $ifNull:["$codAccounting.remittedAmountPaise",0] }),
        } },
        { $set: {
            netPaise: { $subtract:[{ $add:["$prepaidPaise","$codPaise"] },"$refundPaise"] },
            pendingPaise: cond({ $in:[{ $ifNull:["$codAccounting.remittanceStatus","none"] },["pending","none"]] },
                "$codPaise"),
        } },
        { $set: { sale: cond({ $and:[positive("$netPaise"),
            { $not:[{ $in:["$status",["cancelled","returned"]] }] }] },1) } },
    ];
}

export const totals = {
    count: { $sum:1 },
    sales: { $sum:"$sale" },
    active: { $sum:cond({ $in:["$status",["placed","confirmed","processing","shipped","in_transit","out_for_delivery"]] },1) },
    cancelled: { $sum:cond({ $eq:["$status","cancelled"] },1) },
    returned: { $sum:cond({ $eq:["$status","returned"] },1) },
    discrepancies: { $sum:cond({ $and:[isCod,{ $eq:["$codAccounting.remittanceStatus","discrepancy"] }] },1) },
    gross: { $sum:"$grossPaise" }, prepaid: { $sum:"$prepaidPaise" }, cod: { $sum:"$codPaise" },
    refunds: { $sum:"$refundPaise" }, net: { $sum:"$netPaise" },
    pending: { $sum:"$pendingPaise" }, remitted: { $sum:"$remittedPaise" },
};

export function financials(row = {}) {
    return {
        grossOrderValue:rupees(row.gross), capturedPrepaid:rupees(row.prepaid),
        confirmedCodCollected:rupees(row.cod), processedRefunds:rupees(row.refunds),
        netCollectedAmount:rupees(row.net), codRemittancePending:rupees(row.pending),
        codRemitted:rupees(row.remitted), discrepancies:row.discrepancies ?? 0,
    };
}
