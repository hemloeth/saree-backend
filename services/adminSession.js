import crypto from "node:crypto";
import { AdminSession } from "../models/adminModel.js";

export const getWhitelistedEmails = () => (process.env.ADMIN_EMAILS || "")
    .split(",").map(email => email.trim().toLowerCase()).filter(Boolean);

const cookie = "admin_session";
const lifetime = 8 * 60 * 60 * 1000;
const options = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/admin-session" };
const digest = value => crypto.createHash("sha256").update(value).digest("hex");

function sessionFilter(req) {
    const secret = req.cookies?.[cookie];
    if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) return null;
    return { digest: digest(secret), revokedAt: null, expiresAt: { $gt: new Date() } };
}

export async function activeSession(req) {
    const filter = sessionFilter(req);
    if (!filter) return null;
    const session = await AdminSession.findOne(filter).populate("admin");
    if (!session?.admin?.enabled || !getWhitelistedEmails().includes(session.admin.email)) return null;
    return session;
}

export async function endSession(req, res) {
    const filter = sessionFilter(req);
    if (filter) await AdminSession.updateOne(filter, { $set: { revokedAt: new Date() } });
    if (res) res.clearCookie(cookie, options);
}

export async function startSession(req, res, admin) {
    await endSession(req);
    const secret = crypto.randomBytes(32).toString("hex");
    const session = await AdminSession.create({
        admin: admin._id, digest: digest(secret), expiresAt: new Date(Date.now() + lifetime),
    });
    res.cookie(cookie, secret, { ...options, maxAge: lifetime });
    return session.id;
}
