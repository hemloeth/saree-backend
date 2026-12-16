import test from "node:test";
import assert from "node:assert/strict";
import Order from "../models/orderModal.js";

test("order references preserve historical IDs and use 64 bits for new orders", async () => {
    const seen = new Set();
    for (const [storeId, prefix] of [["handloomer", "HL"], ["linen", "LS"]]) {
        const legacy = new Order({ storeId, orderId: prefix + "-20260202-3A5F" });
        await legacy.validate(["orderId"]);
        assert.equal(legacy.orderId, prefix + "-20260202-3A5F");
        for (let i = 0; i < 100; i++) {
            const order = new Order({ storeId });
            await order.validate(["orderId"]);
            const id = order.orderId;
            assert.equal(id.slice(0, 2), prefix);
            assert.match(id, /^[A-Z]{2}-[0-9]{8}-[A-F0-9]{16}$/);
            assert(!seen.has(id));
            seen.add(id);
            await order.validate(["orderId"]);
            assert.equal(order.orderId, id);
        }
    }
});
