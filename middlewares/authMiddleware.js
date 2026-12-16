import { createSecretKey } from "node:crypto";
import jwt from "jsonwebtoken";
import User from "../models/userModal.js";
import { customerCookieName, toCanonicalStoreId } from "../config/stores.js";

export function customerToken(req) {
    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ")) return auth.slice(7);
    const key = customerCookieName(req);
    if (req.cookies) return req.cookies[key];
    return req.headers.cookie?.split(";").map(s => s.trim()).find(s => s.startsWith(key + "="))?.slice(key.length + 1);
}

// jsonwebtoken otherwise parses the same secret as a possible asymmetric
// key on every request. Only the signing key is reused, never a user session.
let secret;
let key;
function verificationKey() {
    const value = process.env.JWT_SECRET;
    if (!value) throw new Error("Missing JWT secret");
    if (value !== secret) {
        key = createSecretKey(Buffer.from(value));
        secret = value;
    }
    return key;
}

function authenticate(optional, extra = "") {
    return async (req, res, next) => {
        const deny = (code = "SESSION_EXPIRED") => {
            if (token && !req.headers.authorization && code === "SESSION_EXPIRED") {
                res.clearCookie?.(customerCookieName(req), { httpOnly: true, secure: process.env.NODE_ENV === "production" });
            }
            return res.status(401).json({ success: false, code, message: "Please sign in again to this store." });
        };
        const expected = req.headers["x-customer-id"];
        const token = customerToken(req);
        if (!token) return optional && (!expected || expected === "guest") ? next() : deny();
        if (expected === "guest") return deny("CUSTOMER_CHANGED");
        let decoded;
        try {
            decoded = jwt.verify(token, verificationKey(), { algorithms: ["HS256"] });
        } catch { return deny(); }

        const storeId = toCanonicalStoreId(req.store?.id);
        if (!storeId || decoded.storeId !== storeId) return deny("CROSS_STORE_SESSION_FORBIDDEN");
        if (!decoded.jti || !decoded.id) return deny();
        if (expected && expected !== decoded.id) return deny("CUSTOMER_CHANGED");
        try {
            const user = await User.findById(decoded.id)
                .select("storeId role name email sessionVersion +revokedTokens " + extra)
                .lean();
            if (!user || user.role !== "user") return deny();
            if (user.storeId !== storeId) return deny("CROSS_STORE_SESSION_FORBIDDEN");
            if (decoded.sessionVersion !== (user.sessionVersion ?? 0) ||
                user.revokedTokens?.some(t => t.jti === decoded.jti)) return deny();
            delete user.revokedTokens;
            if (extra === "cart") {
                req.authCart = user.cart || [];
                delete user.cart;
            }
            if (extra === "phone address") req.authProfile = user;
            req.user = user;
            res.set?.("Cache-Control", "private, no-store");
            return next();
        } catch (err) { return next(err); }
    };
}

export const protect = authenticate(false);
export const protectCartRead = authenticate(false, "cart");
export const protectProfile = authenticate(false, "phone address");
export const optionalProtect = authenticate(true);
