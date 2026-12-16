import test from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import bcrypt from "bcryptjs";
import { checkPassword } from "../services/loginPasswords.js";
import { cardPage, sendPage } from "../services/cardPage.js";

test("card cache uses exact data, separates stores and refreshes raw writes", async () => {
    const data = { stock: 1, price: 200, title: "a".repeat(2048), averageRating: 2 };
    const entry = cardPage("linen", data);
    assert.equal(cardPage("linen", { ...data }), entry);
    assert.notEqual(cardPage("handloomer", data), entry);
    const response = {
        status() { return this; }, type() { return this; }, vary() {},
        set(name, value) { assert.equal(name, "Content-Encoding"); assert.equal(value, "gzip"); },
        send(body) { return body; }
    };
    const req = { acceptsEncodings: () => "gzip" };
    const [a, b] = await Promise.all([sendPage(req, response, entry), sendPage(req, response, entry)]);
    assert.equal(a, b);
    assert.deepEqual(JSON.parse(gunzipSync(a)), data);
    assert.deepEqual(JSON.parse(await sendPage({}, response, entry)), data);
    for (const change of [{ stock: 0 }, { price: 201 }, { averageRating: 3 }, { title: "new" }]) {
        const current = cardPage("linen", { ...data, ...change });
        assert.notEqual(current, entry);
        assert.deepEqual(JSON.parse(current.body), { ...data, ...change });
    }
});

test("large pages bypass retention, and page count and age are bounded", () => {
    const big = { text: "a".repeat(132000) };
    assert.notEqual(cardPage("a", big), cardPage("a", big));
    const original = cardPage("key", {});
    original.expires = 0;
    const next = cardPage("key", {});
    assert.notEqual(original, next);
    for (let i = 0; i < 33; i++) cardPage(String(i), {});
    assert.notEqual(next, cardPage("key", {}));
});

test("worker results stay paired with the requesting login", async () => {
    const hash = bcrypt.hashSync("synthetic-password", 4);
    const inputs = Array.from({ length: 15 }, (_, i) => i % 3 ? "synthetic-password" : "other");
    const matches = await Promise.all(inputs.map(s => checkPassword(s, hash)));
    assert.deepEqual(matches, inputs.map(s => s === "synthetic-password"));
});
