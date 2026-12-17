import Contact from "../models/contactModal.js";
import { getStore } from "../config/stores.js";
import { getTransporter } from "./emailService.js";

export function supportInbox(store) {
    const value = process.env[store.id.toUpperCase() + "_CONTACT_EMAIL"]?.trim()
        || process.env.CONTACT_EMAIL?.trim() || "support@gmail.com";
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value)) {
        throw new Error("Invalid contact inbox configuration");
    }
    return value;
}

// Only new submissions have supportDueAt. Claim each atomically across PM2 processes.
export async function deliverContact(id) {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
    const lease = new Date(Date.now() + 5 * 60_000);
    const contact = await Contact.findOneAndUpdate(
        { ...(id ? { _id: id } : {}), supportDueAt: { $lte: new Date() } },
        { $set: { supportDueAt: lease }, $inc: { supportAttempts: 1 } },
        { new: true, sort: { supportDueAt: 1 } }
    );
    if (!contact) return;
    const claim = { _id: contact._id, storeId: contact.storeId, supportDueAt: lease, supportAttempts: contact.supportAttempts };
    try {
        const store = getStore(contact.storeId);
        const info = await getTransporter().sendMail({
            from: { name: store.name, address: process.env.EMAIL_USER },
            to: supportInbox(store),
            replyTo: { address: contact.email },
            subject: "[" + store.name + "] Customer enquiry #" + contact._id,
            text: [
                "Store: " + store.name + " (" + store.domain + ")",
                "Reference: " + contact._id,
                "Name: " + contact.name,
                "Email: " + contact.email,
                "Phone: " + (contact.phone || "Not supplied"),
                "", "Message:", contact.message,
            ].join("\n"),
        });
        if (!info.accepted?.length) throw new Error("SMTP rejected contact");
    } catch (error) {
        const retry = contact.supportAttempts < 5;
        console.warn("[Contact] Support email", retry ? "retry scheduled" : "failed", contact._id, error.code || "SMTP");
        await Contact.updateOne(claim, retry
            ? { $set: { supportDueAt: new Date(Date.now() + 60_000 * 3 ** (contact.supportAttempts - 1)) } }
            : { $unset: { supportDueAt: 1 }, $set: { supportFailedAt: new Date() } });
        return;
    }
    await Contact.updateOne(claim, { $unset: { supportDueAt: 1 }, $set: { supportSentAt: new Date() } });
}

export function queueContactDelivery(id) {
    return deliverContact(id).catch(() => console.warn("[Contact] Delivery worker unavailable"));
}

export function startContactDelivery() {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) console.warn("[Contact] SMTP credentials missing");
    setInterval(() => queueContactDelivery(), 30_000).unref();
}
