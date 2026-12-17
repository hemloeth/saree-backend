import test from "node:test";
import assert from "node:assert/strict";
import Contact from "../models/contactModal.js";
import controller from "../controllers/contactController.js";
import { deliverContact } from "../services/contactDelivery.js";
import { setTransporterForTest } from "../services/emailService.js";

Object.assign(process.env, { EMAIL_USER: "sender@example.invalid", EMAIL_PASS: "mock" });
for (const key of ["CONTACT_EMAIL", "HANDLOOMER_CONTACT_EMAIL", "LINEN_CONTACT_EMAIL"]) delete process.env[key];

for (const id of ["linen", "handloomer"]) {
    test(id + " saves first and sends separate receipt and support details", async t => {
        const messages = [];
        let record, response, status, update;
        t.mock.method(Contact, "create", async data => (record = { ...data, _id: "ref-test" }));
        t.mock.method(Contact, "findOneAndUpdate", async filter => {
            assert.equal(filter._id, record._id);
            return { ...record, supportAttempts: 1 };
        });
        t.mock.method(Contact, "updateOne", async (query, fields) => { update = fields; });
        setTransporterForTest({ async sendMail(mail) {
            messages.push(mail);
            return { accepted: [mail.to] };
        } });
        const body = { name: "Asha", email: "ASHA@example.invalid", message: "Check order #123", to: "other@example.invalid" };
        if (id === "linen") body.phone = "5550000";
        await controller.submitContactMessage({ store: { id }, ip: "127.0.0.1", body }, {
            status(code) { status = code; return this; },
            json(data) { response = data; },
        }, err => { throw err; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(status, 201);
        assert.equal(record.storeId, id);
        assert.equal(response.contactId, record._id);
        assert.equal(messages.length, 2);
        const support = messages.find(m => m.to === "support@gmail.com");
        assert.equal(support.replyTo.address, "asha@example.invalid");
        assert.ok(support.subject.includes(id === "linen" ? "Linen" : "Handloomer"));
        for (const value of [body.name, body.message, body.phone || "Not supplied", record._id, record.email]) {
            assert.ok(support.text.includes(value));
        }
        assert.ok(messages.some(m => m.to === record.email));
        assert.ok(update.$set.supportSentAt);
    });
}

test("SMTP failure reschedules without resending the customer receipt", async t => {
    let update;
    t.mock.method(Contact, "findOneAndUpdate", async () => ({ _id: "test", storeId: "linen", supportAttempts: 1 }));
    t.mock.method(Contact, "updateOne", async (query, fields) => { update = fields; });
    setTransporterForTest({ async sendMail() { throw new Error("simulated rejection"); } });
    await deliverContact("test");
    assert.ok(update.$set.supportDueAt > new Date());
    assert.equal(update.$set.supportSentAt, undefined);
});
