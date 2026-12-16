import asyncHandler from "../utils/asyncHandler.js";
import { activeSession } from "../services/adminSession.js";

export const adminProtect = asyncHandler(async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const session = await activeSession(req);
    if (!session) return res.status(401).json({ success: false, message: "Admin sign-in required" });
    req.admin = req.user = session.admin;
    req.adminSessionId = session.id;
    next();
});
