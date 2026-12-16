import { batchById } from "../utils/batchById.js";
import mongoose from "mongoose";
import User from "../models/userModal.js";
import Product from "../models/productModal.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";

const MAX_QTY_PER_LINE = 10;

function validProductId(productId) {
    if (typeof productId !== "string" || !mongoose.Types.ObjectId.isValid(productId)) {
        throw new AppError("Invalid product in your cart", 400);
    }
    return new mongoose.Types.ObjectId(productId);
}

function owner(req) {
    return { _id: req.user._id, storeId: req.user.storeId };
}

// Only public catalogue fields are batched. Cart quantities and customer
// identifiers remain private to the request that produced the lines.
function productsById(ids) {
    return Product.find({ _id: { $in: ids } })
        .select("-mainImageInfo -galleryImages.title -galleryImages.description -galleryImages.caption -galleryImages.alt -galleryImages._id")
        .lean();
}
const readProduct = batchById(productsById);

// Read products once per response. Preserve line order and the populated
// productId contract, omitting image metadata unused by either cart.
async function sendCart(res, user, filter = null) {
    if (!user) throw new AppError("User not found", 404);
    const lines = user.cart || [];
    if (!lines.length) return res.status(200).json({ success: true, cart: [] });

    const products = lines.length === 1
        ? [await readProduct(lines[0].productId)].filter(Boolean)
        : await productsById(lines.map(line => line.productId));
    const byId = new Map(products.map(product => [String(product._id), product]));
    const cart = [];
    const missing = [];
    for (const line of lines) {
        const product = byId.get(String(line.productId));
        if (product) cart.push({ _id: line._id, quantity: line.quantity, productId: product });
        else if (line._id) missing.push(line._id);
    }
    if (filter && missing.length) {
        // A concurrent re-add has a different line ID and must survive cleanup.
        await User.updateOne(filter, { $pull: { cart: { _id: { $in: missing } } } });
    }
    return res.status(200).json({ success: true, cart });
}

const getCart = asyncHandler(async (req, res) => {
    const filter = owner(req);
    const user = req.authCart ? { cart: req.authCart } : await User.findOne(filter).select("cart").lean();
    return sendCart(res, user, filter);
});

// Return the post-write cart atomically. A second user lookup can race a
// different tab, and would hydrate a second copy of the customer document.
function changeCart(filter, update, options = {}) {
    return User.findOneAndUpdate(filter, update, {
        ...options, returnDocument: "after", projection: { cart: 1 },
    }).lean();
}

const addToCart = asyncHandler(async (req, res) => {
    const { productId, quantity = 1 } = req.body;
    if (!productId) throw new AppError("Product ID is required", 400);
    const id = validProductId(productId);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY_PER_LINE) {
        throw new AppError(`Quantity must be a whole number between 1 and ${MAX_QTY_PER_LINE}`, 400);
    }
    if (!await Product.exists({ _id: id })) {
        throw new AppError("Product not found or is no longer available", 404);
    }

    // MongoDB evaluates this expression against the current cart under the
    // document lock. Only validated ObjectIds and integers enter the pipeline.
    const lines = { $ifNull: ["$cart", []] };
    const cart = { $cond: [
        { $in: [id, { $ifNull: ["$cart.productId", []] }] },
        { $map: { input: lines, as: "line", in: { $cond: [
            { $eq: ["$$line.productId", id] },
            { $mergeObjects: ["$$line", {
                quantity: { $min: [MAX_QTY_PER_LINE, { $add: ["$$line.quantity", quantity] }] },
            }] },
            "$$line",
        ] } } },
        { $concatArrays: [lines, [{ _id: new mongoose.Types.ObjectId(), productId: id, quantity }]] },
    ] };
    const user = await changeCart(owner(req), [{ $set: { cart } }], { updatePipeline: true });
    return sendCart(res, user);
});

const updateCartItem = asyncHandler(async (req, res) => {
    const { productId, quantity } = req.body;
    if (!productId) throw new AppError("Product ID is required", 400);
    const id = validProductId(productId);
    if (!Number.isInteger(quantity)) throw new AppError("Quantity must be a valid whole number", 400);
    if (quantity <= 0) return removeLine(req, res, id);
    const user = await changeCart(
        { ...owner(req), "cart.productId": id },
        { $set: { "cart.$[line].quantity": Math.min(quantity, MAX_QTY_PER_LINE) } },
        { arrayFilters: [{ "line.productId": id }] }
    );
    if (!user) throw new AppError("This item is no longer in your cart. Please refresh.", 409);
    return sendCart(res, user);
});

async function removeLine(req, res, productId) {
    const user = await changeCart(owner(req), { $pull: { cart: { productId } } });
    return sendCart(res, user);
}

const removeFromCart = asyncHandler(async (req, res) =>
    removeLine(req, res, validProductId(req.params.productId))
);

const clearCart = asyncHandler(async (req, res) => {
    await User.updateOne(owner(req), { $set: { cart: [] } });
    res.status(200).json({ success: true, cart: [] });
});

const syncCart = asyncHandler(async (req, res) => {
    const { items } = req.body;
    if (!Array.isArray(items)) throw new AppError("Items array is required", 400);
    const quantities = new Map();
    for (const item of items) {
        if (!mongoose.isObjectIdOrHexString(item?.productId)) continue;
        const key = String(item.productId).toLowerCase();
        const qty = Number.isInteger(item.quantity) ? item.quantity : 1;
        quantities.set(key, Math.max(quantities.get(key) || 1, Math.min(qty, MAX_QTY_PER_LINE)));
    }

    const ids = [...quantities.keys()];
    const products = ids.length ? await Product.find({ _id: { $in: ids } }).select("_id").lean() : [];
    const valid = new Set(products.map(p => String(p._id)));
    const filter = owner(req);
    const writes = [];
    for (const [key, quantity] of quantities) {
        if (!valid.has(key)) continue;
        const productId = new mongoose.Types.ObjectId(key);
        // Insert only if absent. $max preserves a higher quantity, including
        // one added by another request while login synchronization is running.
        writes.push({ updateOne: {
            filter: { ...filter, "cart.productId": { $ne: productId } },
            update: { $push: { cart: { productId, quantity } } },
        } }, { updateOne: {
            filter: { ...filter, "cart.productId": productId },
            update: { $max: { "cart.$.quantity": quantity } },
        } });
    }
    if (writes.length) await User.bulkWrite(writes, { ordered: true });
    const user = await User.findOne(filter).select("cart").lean();
    return sendCart(res, user);
});

export default { getCart, addToCart, updateCartItem, removeFromCart, clearCart, syncCart };
