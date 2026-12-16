import { getStore, storeForOrigin, toCanonicalStoreId } from "../config/stores.js";

// A store selector is routing context. Customer access still requires an authenticated owner.
function inspect(req) {
  const headers = req.headers || {};
  const raw = headers["x-store-id"];
  const id = toCanonicalStoreId(raw);
  if (raw !== undefined && !id) return { code: "INVALID_STORE_ID" };
  let store = id ? getStore(id) : null;
  for (const field of ["origin", "referer"]) {
    if (headers[field] === undefined) continue;
    const match = storeForOrigin(headers[field], field === "referer");
    if (!match) return { code: "UNKNOWN_STORE_ORIGIN" };
    if (store && store !== match) return { code: "STORE_CONTEXT_MISMATCH" };
    store = match;
  }
  return { store };
}

export const resolveStore = req => inspect(req).store || null;

export function storeMiddleware(req, res, next) {
  // Mounted at /api. Carrier and gateway callbacks resolve ownership from the saved order.
  const path = req.path || "";
  if (req.method === "POST" && ["/order/webhook", "/order/carrier-events"].includes(path)) return next();
  const global = /^\/(admin(?:-auth)?|order\/admin)(?:\/|$)/.test(path);
  const {store, code} = inspect(req);
  if (code || (!global && !store)) {
    return res.status(400).json({success:false, code:code || "STORE_REQUIRED", message:"Missing, invalid or conflicting storefront."});
  }
  // Admin filters are handled by admin controllers, independently of the dashboard origin.
  if (global) return next();
  req.store = store;
  res.vary?.("X-Store-Id").vary("Origin").vary("Referer");
  res.setHeader?.("X-Store-Id", store.id);
  return next();
}

export function enforceStoreContext(req, res, next) {
  if (!req.user || req.user.role === "admin") return next();
  const store = toCanonicalStoreId(req.user.storeId);
  if (!store || store !== req.store?.id) {
    return res.status(401).json({success:false, code:"CROSS_STORE_SESSION_FORBIDDEN", message:"Please sign in to this store."});
  }
  return next();
}
export default {resolveStore, storeMiddleware, enforceStoreContext};
