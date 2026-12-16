import { test } from "node:test";
import assert from "node:assert/strict";
import Product from "../models/productModal.js";
import Review from "../models/reviewModal.js";
import products, { getSitemapProducts } from "../controllers/productController.js";

function response() {
    return {
        code: 200, setHeader() {},
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; },
    };
}
const id = n => n.toString(16).padStart(24, "0");

test("store-specific sitemap uses one bounded keyset query without totals or reviews", async t => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({
        _id: id(i + 1), name: "Fabric", sku: "A-" + i, price: 500, galleryImages: ["private"]
    }));
    const queries = [];
    t.mock.method(Review, "aggregate", () => assert.fail("ratings in sitemap"));
    t.mock.method(Product, "countDocuments", () => assert.fail("count in sitemap"));
    t.mock.method(Product, "find", (filter, fields) => {
        const query = { filter, fields };
        queries.push(query);
        return {
            sort(order) { query.order = order; return this; },
            limit(n) { query.limit = n; return this; },
            lean() { return filter._id ? rows.slice(1000) : rows.slice(); },
        };
    });
    for (const store of [{ id: "linen" }, { id: "handloomer" }]) {
        const res = response();
        await getSitemapProducts({ store, query: {} }, res);
        assert.equal(res.code, 200);
        assert.equal(res.body.items.length, 1000);
        const linen = store.id === "linen";
        assert.deepEqual(res.body.items[0], linen ? id(1) : { name: "Fabric", sku: "A-0" });
        assert.equal(res.body.next, id(1000));
        assert.deepEqual(queries.at(-1), {
            filter: {}, fields: linen ? { _id: 1 } : { _id: 1, name: 1, sku: 1 },
            limit: 1001, order: { _id: 1 }
        });
        await getSitemapProducts({ store, query: { after: res.body.next } }, res);
        assert.deepEqual(queries.at(-1).filter, { _id: { $gt: id(1000) } });
        assert.equal(res.body.items.length, 1);
        assert.equal(res.body.next, null);
    }
    for (const after of ["", "xyz", [id(0)], { $gt: "" }]) {
        const res = response();
        await getSitemapProducts({ store: { id: "linen" }, query: { after } }, res);
        assert.equal(res.code, 400);
    }
    assert.equal(queries.length, 4);
});

test("canonical hyphenated SKU beats shorter suffix and uses one indexed lookup", async t => {
    const find = t.mock.method(Product, "find", () => ({ lean: async () => [
        { _id: id(1), sku: "42", name: "Other" },
        { _id: id(2), sku: "COT-42", name: "Lab Cotton" }
    ] }));
    const ratings = t.mock.method(Review, "aggregate", async () => []);
    const res = response();
    await products.getProductBySlug({ store: { id: "linen" }, params: { slug: "lab-cotton-COT-42" } }, res);
    assert.equal(res.body.product.sku, "COT-42");
    assert.equal(find.mock.callCount(), 1);
    const keys = find.mock.calls[0].arguments[0].sku.$in;
    assert.ok(keys.includes("COT-42") && keys.every(k => typeof k === "string"));
    assert.equal(ratings.mock.calls[0].arguments[0][0].$match.storeId, "linen");
});

test("indexes include the stable pagination tie breaker", () => {
    const indexes = Product.schema.indexes().map(([spec]) => JSON.stringify(spec));
    for (const fields of [{ createdAt: -1, _id: 1 }, { isFeatured: -1, isNewArrival: -1, createdAt: -1, _id: 1 }]) {
        assert.ok(indexes.includes(JSON.stringify(fields)));
    }
});
