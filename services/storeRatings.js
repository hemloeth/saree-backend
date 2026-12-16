import { batchById } from "../utils/batchById.js";
import Review from "../models/reviewModal.js";
import { requestStoreId } from "../config/stores.js";

export function approvedReviews(storeId) {
    return { storeId, $or: [
        { status: "approved", isApproved: { $ne: false } },
        { status: { $exists: false }, isApproved: true }
    ] };
}

function readStats(ids, storeId) {
    return Review.aggregate([
        { $match: { ...approvedReviews(storeId), product: { $in: ids } } },
        { $group: { _id: "$product", avg: { $avg: "$rating" }, count: { $sum: 1 } } }
    ]);
}

const singleRating = batchById(readStats);
function withRating(product, stats) {
    return { ...product, averageRating: stats ? Math.round(stats.avg * 10) / 10 : 0, numReviews: stats?.count || 0 };
}

// Products and stock are shared. Rating batches are scoped by storefront.
export async function ratingsFor(req, products) {
    if (!products.length) return products;
    const storeId = requestStoreId(req);
    if (products.length === 1) {
        const product = products[0];
        return [withRating(product, await singleRating(product._id, storeId))];
    }
    const rows = await readStats(products.map(p => p._id), storeId);
    const byProduct = new Map(rows.map(row => [String(row._id), row]));
    return products.map(product => withRating(product, byProduct.get(String(product._id))));
}
