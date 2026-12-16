import "dotenv/config";

const prod = process.env.NODE_ENV === "production";
function origin(value) {
  const url = new URL(value);
  const local = !prod && ["localhost", "127.0.0.1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid storefront origin");
  }
  return url.origin;
}

/**
 * Centralized Store Configuration
 * 
 * Supported Stores:
 * - "handloomer": Handloomer (original production store)
 * - "linen": House of Qalakari (linen sarees store)
 * 
 * Rules:
 * - Shared: Products, Inventory, Categories, Collections, Admin Dashboard, Razorpay, Shiprocket
 * - Isolated: Customer Accounts, Sessions, Orders, Carts, Wishlists, Addresses, OTPs, Reviews
 */

export const STORES = {
  handloomer: {
    id: "handloomer",
    logoFile: "handloomer.jpg",
    name: "Handloomer",
    brandTitle: "MS HANDLOOM",
    legalName: "MS Handloom Weaving Co.",
    domain: "handloomer.com",
    frontendUrl: process.env.HANDLOOMER_FRONTEND_URL || "https://handloomer.com",
    allowedOrigins: [
      "https://handloomer.com",
      "https://www.handloomer.com",
    ],
    supportEmail: "support@handloomer.com",
    supportPhone: "+91 98765 43210",
    orderPrefix: "HL",
    invoiceHeader: "MS HANDLOOM",
    invoiceAddress: "Handloom Weavers Hub, Varanasi, Uttar Pradesh, India",
  },
  linen: {
    id: "linen",
    logoFile: "linen.png",
    name: "House of Qalakari",
    brandTitle: "HOUSE OF QALAKARI",
    legalName: "House of Qalakari Handloom Co.",
    domain: "linensaree.com",
    frontendUrl: process.env.LINEN_FRONTEND_URL || "https://linensaree.com",
    allowedOrigins: [
      "https://linensaree.com",
      "https://www.linensaree.com",
    ],
    supportEmail: "support@linensaree.com",
    supportPhone: "+91 98765 43210",
    orderPrefix: "LS",
    invoiceHeader: "HOUSE OF QALAKARI",
    invoiceAddress: "Pure Handloom Linen Center, Bhagalpur, Bihar, India",
  },
};

// The shared API is not a customer storefront. Preview origins require explicit opt-in.
const apiHosts = new Set(["sareeghar.com", "www.sareeghar.com"]);
const byOrigin = new Map();
for (const store of Object.values(STORES)) {
  const ports = store.id === "linen" ? [3001, 3102] : [3000, 3101];
  const dev = prod ? [] : ports.flatMap(port => ["http://localhost:" + port, "http://127.0.0.1:" + port]);
  const extra = (process.env[store.id.toUpperCase() + "_EXTRA_ORIGINS"] || "").split(",").map(x => x.trim()).filter(Boolean);
  // Both storefronts dispatch from the same warehouse.
  store.pickupLocation = process.env.SHIPROCKET_PICKUP_LOCATION?.trim() || "Primary";
  store.pickupPincode = process.env.SHIPROCKET_PICKUP_PINCODE?.trim() || "812002";
  if (!/^\d{6}$/.test(store.pickupPincode)) throw new Error("Invalid pickup PIN for " + store.id);
  store.frontendUrl = origin(store.frontendUrl);
  store.invoicePrefix = store.orderPrefix + "-INV";
  store.allowedOrigins = Object.freeze([...new Set([...store.allowedOrigins, store.frontendUrl, ...extra, ...dev].map(origin))]);
  for (const url of store.allowedOrigins) {
    if (apiHosts.has(new URL(url).hostname.replace(/\.$/, ""))) throw new Error("API host cannot be a storefront");
    if (byOrigin.has(url)) throw new Error("Overlapping storefront origins: " + url);
    byOrigin.set(url, store);
  }
  Object.freeze(store);
}
Object.freeze(STORES);
export const VALID_STORE_IDS = Object.freeze(Object.keys(STORES));
export function toCanonicalStoreId(value) {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  return Object.hasOwn(STORES, key) ? key : null;
}
export const isValidStoreId = value => toCanonicalStoreId(value) !== null;
export function getStore(value) {
  const id = toCanonicalStoreId(value);
  if (!id) throw Object.assign(new Error("Missing or invalid store identity"), {code:"INVALID_STORE_ID", statusCode:400, isOperational:true});
  return STORES[id];
}
export const getStoreConfig = getStore;
export const getAllAllowedOrigins = () => [...byOrigin.keys()];
export function storeForOrigin(value, referer = false) {
  try {
    const url = new URL(value);
    if (url.username || url.password || (!referer && url.origin !== value)) return null;
    return byOrigin.get(url.origin) || null;
  } catch { return null; }
}
export const requestStoreId = req => getStore(req.store?.id).id;
export const customerCookieName = req => requestStoreId(req) + "_customer_session";
export default { STORES, VALID_STORE_IDS, toCanonicalStoreId, isValidStoreId, getStore, getStoreConfig, getAllAllowedOrigins };
