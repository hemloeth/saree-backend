import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ExpiringMap } from "../utils/expiringMap.js";
import { resolveTracking } from "../services/shiprocketTracking.js";

test("public reads do not initialize the invoice or upload engines", async () => {
    const require = createRequire(import.meta.url);
    await import("../services/invoiceService.js");
    const { extractR2Key } = await import("../utils/r2Upload.js");
    assert.equal(extractR2Key("https://media.example.invalid/images/lab.webp"), "images/lab.webp");
    for (const engine of ["pdfkit", "sharp", "@aws-sdk/client-s3"]) {
        assert.equal(require.cache[require.resolve(engine)], undefined, engine);
    }
});

test("expiry is per key and renewing one key keeps its full window", t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
    const entries = new ExpiringMap(1000);
    entries.set("handloomer/ip", [1]);
    entries.set("linen/ip", [2]);
    t.mock.timers.tick(600);
    entries.set("linen/ip", [2, 3]);
    t.mock.timers.tick(400);
    assert.equal(entries.get("handloomer/ip"), undefined);
    assert.deepEqual(entries.get("linen/ip"), [2, 3]);
    t.mock.timers.tick(600);
    assert.equal(entries.get("linen/ip"), undefined);
});

test("tracking drops the oldest entry after 500 distinct keys and preserves cache hits", async () => {
    let calls = 0;
    const load = async () => {
        calls++;
        return { awb_code: "SYNTHETIC", current_status: "In Transit" };
    };
    for (let i = 0; i <= 500; i++) assert.ok(await resolveTracking("sample:" + i, load));
    await resolveTracking("sample:500", load);
    assert.equal(calls, 501);
    await resolveTracking("sample:0", load);
    assert.equal(calls, 502);
});

test("disabled caching retains nothing", () => {
    const entries = new ExpiringMap(0);
    entries.set("test", "never retained");
    assert.equal(entries.get("test"), undefined);
});
