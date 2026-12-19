import { log } from "../lib/diagnostics.js";
import crypto from "node:crypto";
import { parse } from "node:querystring";
import {
    normalizeShopDomain,
    isShopBlocked,
} from "../lib/blockedShops.js";

export function verifyAppProxy(req, res, next) {
    try {
        // Use the complete query, including duplicates past the simple
        // Express parser's key limit. Node bounds the HTTP request line.
        const index = req.originalUrl.indexOf("?");
        const query = parse(index < 0 ? "" : req.originalUrl.slice(index + 1), "&", "=", { maxKeys: 0 });
        const { signature, shop, timestamp } = query;
        const secret = process.env.SHOPIFY_API_SECRET;
        const shopDomain = typeof shop === "string" && normalizeShopDomain(shop);

        if (
            !secret || !shopDomain || shop.toLowerCase() !== shopDomain ||
            typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) ||
            typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) ||
            Array.isArray(query.path_prefix) || Array.isArray(query.logged_in_customer_id)
        ) {
            return res.status(401).json({
                error: "Unauthorised request",
            });
        }

        // Limit the age of signed requests. This is not a one-time nonce.
        const ageSeconds = Math.abs(
            Math.floor(Date.now() / 1000) - Number(timestamp)
        );

        if (ageSeconds > 300) {
            return res.status(401).json({
                error: "Expired request",
            });
        }

        const message = Object.entries(query)
            .filter(([key]) => key !== "signature")
            .map(([key, value]) => {
                const normalizedValue = Array.isArray(value)
                    ? value.map(String).join(",")
                    : String(value);

                return `${key}=${normalizedValue}`;
            })
            .sort()
            .join("");

        const expected = crypto
            .createHmac(
                "sha256",
                secret
            )
            .update(message)
            .digest("hex");

        const suppliedBuffer =
            Buffer.from(signature, "hex");

        const expectedBuffer =
            Buffer.from(expected, "hex");

        if (
            suppliedBuffer.length !== expectedBuffer.length ||
            !crypto.timingSafeEqual(
                suppliedBuffer,
                expectedBuffer
            )
        ) {
            return res.status(401).json({
                error: "Unauthorised request",
            });
        }

        // Shopify signs sorted pairs without separators. Require exactly one
        // possible shop and time in those authenticated bytes. The anchored
        // single-label domain and fixed-width timestamp fix their end points.
        // Other signed parameters can repeat but never grant any authority.
        if (
            message.match(/shop=[a-z0-9][a-z0-9-]*\.myshopify\.com/gi)?.length !== 1 ||
            message.match(/timestamp=\d{10}/gi)?.length !== 1
        ) {
            return res.status(401).json({ error: "Unauthorised request" });
        }

        if (isShopBlocked(shopDomain)) {
            return res.status(403).json({
                error: "Store access suspended",
            });
        }

        req.shopDomain = shopDomain;
        return next();
    } catch (error) {
        log.proxyFailed(error);

        return res.status(401).json({
            error: "Unauthorised request",
        });
    }
}
