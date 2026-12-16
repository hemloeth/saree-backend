import { gzip } from "node:zlib";
import { promisify } from "node:util";

const zip = promisify(gzip);
const pages = new Map();
const maxPages = 32;
const maxBytes = 128 * 1024;
const lifetime = 15_000;

// Cache the encoded representation, never the decision that inventory is
// current. Direct stock updates can bypass timestamps or occur on another
// instance. Byte comparison includes all product fields and store ratings.
export function cardPage(key, data) {
    const body = Buffer.from(JSON.stringify(data));
    if (body.length > maxBytes) return { body };
    const old = pages.get(key);
    if (old && old.expires > performance.now() && old.body.equals(body)) return old;
    const entry = { body, expires: performance.now() + lifetime };
    if (!pages.has(key) && pages.size >= maxPages) pages.delete(pages.keys().next().value);
    pages.set(key, entry);
    return entry;
}

export async function sendPage(req, res, entry) {
    res.status(200).type("json");
    if (entry.body.length >= 1024 && req.acceptsEncodings?.("gzip", "identity") === "gzip") {
        res.vary("Accept-Encoding");
        entry.zipped ??= zip(entry.body, { level: 2 }).catch(() => null);
        const compressed = await entry.zipped;
        if (compressed) {
            res.set("Content-Encoding", "gzip");
            return res.send(compressed);
        }
    }
    return res.send(entry.body);
}
