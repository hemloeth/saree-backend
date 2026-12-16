import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import User from "../models/userModal.js";
import Product from "../models/productModal.js";
import Review from "../models/reviewModal.js";
import cart from "../controllers/cartController.js";
import customers from "../controllers/userController.js";
import products from "../controllers/productController.js";
import { protectCartRead, protectProfile } from "../middlewares/authMiddleware.js";

function response() {
    return {
        code: 200, set() {}, setHeader() {},
        type() { return this; },
        status(code) { this.code = code; return this; },
        send(body) { this.body = JSON.parse(body); return this; },
        json(body) { this.body = body; return this; },
    };
}
const uid = "1234567890abcdef12345678";
const pid = "abcdef123456789012345678";
const fail = err => { throw err; };
const customer = { _id: uid, name: "Example", role: "user", storeId: "linen", sessionVersion: 0 };

test("auth fetches fresh session data and a profile does not read the user twice", async t => {
    const original = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "isolated-test-secret";
    t.after(() => {
        if (original === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = original;
    });
    const token = jwt.sign({ storeId: "linen", id: uid, jti: "example", sessionVersion: 0 }, process.env.JWT_SECRET);
    const headers = { authorization: "Bearer " + token, "x-customer-id": uid };
    const req = { store: { id: "linen" }, headers };
    const res = response();
    let revoked = false;
    const lookup = t.mock.method(User, "findById", () => ({
        select(fields) {
            assert.match(fields, /\+revokedTokens/);
            assert.doesNotMatch(fields, /password/);
            return { lean: async () => ({ ...customer, address: [{ city: "Pune" }],
                revokedTokens: revoked ? [{ jti: "example" }] : [] }) };
        },
    }));
    await protectProfile(req, res, () => customers.getProfile(req, res, fail));
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(res.body.user.address[0].city, "Pune");
    assert.equal(req.user.revokedTokens, undefined);
    revoked = true;
    await protectCartRead({ store: req.store, headers }, res, () => assert.fail("revoked token accepted"));
    assert.equal(res.code, 401);
    assert.equal(lookup.mock.callCount(), 2);
    await protectProfile({ store: { id: "handloomer" }, headers }, res, () => assert.fail("wrong store"));
    assert.equal(res.code, 401);
    assert.equal(lookup.mock.callCount(), 2);
});

test("cart read reuses the authenticated lines and update returns the atomic post-image", async t => {
    const req = { user: customer, authCart: [{ productId: pid, quantity: 1 }] };
    const res = response();
    t.mock.method(User, "findOne", () => assert.fail("duplicate user read"));
    const read = t.mock.method(Product, "find", () => ({
        select() { return this; }, lean: async () => [{ _id: pid, stock: 4, price: 435 }],
    }));
    await cart.getCart(req, res, fail);
    assert.equal(res.body.cart[0].productId.price, 435);
    const write = t.mock.method(User, "findOneAndUpdate", (filter, update, opts) => {
        assert.equal(filter.storeId, customer.storeId);
        assert.equal(filter._id, uid);
        assert.equal(opts.returnDocument, "after");
        assert.deepEqual(opts.projection, { cart: 1 });
        assert.equal(update.$set["cart.$[line].quantity"], 10);
        return { lean: async () => ({ cart: [{ productId: pid, quantity: 10 }] }) };
    });
    await cart.updateCartItem({ ...req, body: { productId: pid, quantity: 12 } }, res, fail);
    assert.equal(res.body.cart[0].quantity, 10);
    assert.equal(read.mock.callCount(), 2);
    assert.equal(write.mock.callCount(), 1);
});

test("simultaneous card requests share only their own store and refresh after completion", async t => {
    let price = 450;
    const finds = t.mock.method(Product, "find", () => ({
        sort() { return this; }, skip() { return this; }, limit() { return this; },
        lean() { return this; }, then(resolve) { resolve([{ _id: pid, price }]); },
    }));
    t.mock.method(Product, "countDocuments", () => ({ hint: async () => 1 }));
    t.mock.method(Review, "aggregate", async ([{ $match }]) => [
        { _id: pid, avg: $match.storeId === "linen" ? 2 : 4, count: 1 },
    ]);
    async function cards(id) {
        const res = response();
        await products.getAllProducts({ store: { id }, query: { view: "cards", limit: "20" } }, res);
        assert.equal(res.code, 200);
        return res.body.products[0];
    }
    const rows = await Promise.all(["linen", "linen", "handloomer"].map(cards));
    assert.deepEqual(rows.map(p => p.averageRating), [2, 2, 4]);
    assert.equal(finds.mock.callCount(), 2);
    price = 600;
    assert.equal((await cards("linen")).price, 600);
    assert.equal(finds.mock.callCount(), 3);
});

test("batch reads split by store, cap the group size and never retain completed reads", async () => {
    const { batchById } = await import("../utils/batchById.js");
    const sizes = [];
    const read = batchById(async (ids, store) => {
        sizes.push(ids.length);
        return ids.reverse().map(_id => ({ _id, store }));
    });
    const jobs = Array.from({ length: 65 }, (_, i) => read(String(i), "linen"));
    jobs.push(read("0", "handloomer"));
    const rows = await Promise.all(jobs);
    assert.deepEqual(sizes, [32, 32, 1, 1]);
    assert.equal(rows[0].store, "linen");
    assert.equal(rows[65].store, "handloomer");
    assert.ok(rows.slice(0, 65).every((row, i) => row._id === String(i)));
    await read("0", "linen");
    assert.equal(sizes.length, 5);
});

test("a failed batch rejects all waiters and allows a fresh retry", async () => {
    const { batchById } = await import("../utils/batchById.js");
    let attempts = 0;
    const read = batchById(async ids => {
        if (++attempts === 1) throw new Error("retry");
        return ids.map(_id => ({ _id }));
    });
    const failed = await Promise.allSettled([read(pid), read(pid)]);
    assert.ok(failed.every(row => row.status === "rejected" && row.reason.message === "retry"));
    assert.equal((await read(pid))._id, pid);
    assert.equal(attempts, 2);
});
