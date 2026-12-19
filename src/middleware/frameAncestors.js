import { normalizeShopDomain } from "../lib/blockedShops.js";
import { verifySessionToken, getShopDomainFromSessionPayload } from "../lib/verifySessionToken.js";
import { shopify } from "../lib/shopify.js";

const adminOrigin = "https://admin.shopify.com";

// Document navigation can precede App Bridge authentication. This decision
// controls embedding only. It must never establish an API session or install.
async function verifiedFrameShop(req) {
    const query = req.query;
    const authorization = req.headers.authorization;
    // App proxy signatures and JSON API calls have their own verification
    // middleware. They never need to widen the document framing policy.
    if (query.signature !== undefined || /^application\/json(?:;|$)/i.test(req.headers["content-type"]) ||
        (!authorization && query.id_token === undefined && query.hmac === undefined)) return null;

    const shop = normalizeShopDomain(query.shop);
    if (query.shop !== undefined && (!shop || query.shop !== shop)) return null;

    if (query.id_token !== undefined || authorization !== undefined) {
        if (authorization !== undefined && !authorization.startsWith("Bearer ")) return null;
        const token = authorization?.slice(7) ?? query.id_token;
        if (typeof token !== "string" || (query.id_token !== undefined && token !== query.id_token)) {
            return null;
        }
        const payload = await verifySessionToken(token);
        const domain = getShopDomainFromSessionPayload(payload);
        const origin = `https://${domain}`;
        if (payload.dest !== origin || payload.iss !== `${origin}/admin` || (shop && shop !== domain)) {
            return null;
        }
        return domain;
    }

    // For a signed Shopify launch without an ID token the SDK checks both
    // the Admin HMAC and its freshness. A shop or encoded host alone is insufficient.
    if (!shop || typeof query.hmac !== "string" || !/^[a-f0-9]{64}$/.test(query.hmac) ||
        typeof query.timestamp !== "string" || !/^\d{10}$/.test(query.timestamp)) return null;

    return await shopify.utils.validateHmac(query) ? shop : null;
}

export async function frameAncestors(req, res, next) {
    res.locals.frameAncestors = adminOrigin;
    if (req.method === "GET" || req.method === "HEAD") {
        // Keep per-shop document headers out of shared caches. Vite's hashed
        // assets have no shop context and can retain their normal caching.
        if (!req.path.startsWith("/assets/") || req.query.id_token || req.query.hmac || req.headers.authorization) {
            res.set("Cache-Control", "private, no-store");
        }
        try {
            const domain = await verifiedFrameShop(req);
            if (domain) res.locals.frameAncestors = `https://${domain} ${adminOrigin}`;
        } catch {
            // Unsigned returns and expired launches can still bootstrap in
            // Shopify Admin. Never reflect request values or log credentials.
        }
    }
    next();
}
