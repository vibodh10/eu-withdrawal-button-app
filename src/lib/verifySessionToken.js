import { jwtVerify } from "jose";
import { normalizeShopDomain } from "./blockedShops.js";

export function getShopDomainFromSessionPayload(payload) {
    // Compare the signed strings themselves. URL parsing can silently remove
    // a default port, user info or path segments from an apparent origin.
    const destination = payload?.dest;
    const scheme = "https://";
    const shopDomain = typeof destination === "string" && destination.startsWith(scheme)
        ? normalizeShopDomain(destination.slice(scheme.length))
        : null;
    const label = shopDomain?.split(".")[0];

    if (
        !shopDomain || label.length > 63 || label.endsWith("-") ||
        destination !== `${scheme}${shopDomain}` ||
        payload.iss !== `${destination}/admin`
    ) {
        throw new Error("Invalid Shopify session token destination");
    }

    return shopDomain;
}

export async function verifySessionToken(token) {
    const apiKey = process.env.SHOPIFY_API_KEY;
    const apiSecret = process.env.SHOPIFY_API_SECRET;

    if (!apiKey || !apiSecret) {
        throw new Error("Shopify authentication is not configured");
    }

    const secret = new TextEncoder().encode(apiSecret);

    const { payload } = await jwtVerify(token, secret, {
        algorithms: ["HS256"],
        audience: apiKey,
        requiredClaims: ["iss", "dest", "exp", "nbf"],
    });

    // JOSE also accepts arrays containing the audience. Shopify Admin ID
    // tokens must identify this one app with a single client ID.
    if (payload.aud !== apiKey) {
        throw new Error("Invalid Shopify session token audience");
    }

    if (
        !Number.isFinite(payload.exp) ||
        !Number.isFinite(payload.nbf)
    ) {
        throw new Error("Shopify session token is missing time claims");
    }

    getShopDomainFromSessionPayload(payload);

    return payload;
}
