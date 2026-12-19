import { createHash } from "node:crypto";
import { normalizeShopDomain } from "./blockedShops.js";
import { verifyWebhookHmac } from "./shopify.js";

export function receiptKey(...parts) {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function decimalId(value) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        return String(value);
    }
    return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

function domain(value) {
    return typeof value === "string" ? normalizeShopDomain(value) : null;
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function customerFields(body, topic) {
    const request = topic === "customers/data_request";
    const requestId = decimalId(body.data_request?.id);
    if (!isObject(body.customer) ||
        (request && (!requestId || "orders_to_redact" in body)) ||
        (!request && ("data_request" in body || "orders_requested" in body))) return null;

    const email = body.customer.email;
    if (email != null && typeof email !== "string") return null;
    const orders = (request ? body.orders_requested : body.orders_to_redact) ?? [];
    if (!Array.isArray(orders)) return null;
    const orderIds = orders.map(decimalId);
    if (orderIds.includes(null)) return null;

    return {
        requestId,
        email: email?.trim().toLowerCase() || null,
        orderIds: orderIds.map(id => "gid://shopify/Order/" + id),
    };
}

// Shopify authenticates the bytes, not the topic, domain, delivery ID or time
// headers. Use the latter only for consistency, deduplication and narrowing.
export function verifyDelivery(req, topic) {
    const { rawBody, headers } = req;
    const hmac = headers["x-shopify-hmac-sha256"];
    if (!Buffer.isBuffer(rawBody) || typeof hmac !== "string" ||
        !verifyWebhookHmac(rawBody, hmac)) return { error: 401 };

    let body;
    try {
        body = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return { error: 400 };
    }
    const headerDomain = domain(headers["x-shopify-shop-domain"]);
    const deliveryId = headers["x-shopify-webhook-id"];
    const timestamp = headers["x-shopify-triggered-at"];
    const triggeredAt = new Date(timestamp);
    if (!isObject(body) || !headerDomain || headers["x-shopify-topic"] !== topic ||
        typeof deliveryId !== "string" || !deliveryId.trim() ||
        typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(timestamp) ||
        !Number.isFinite(triggeredAt.getTime()) ||
        triggeredAt.getTime() > Date.now() + 60_000) return { error: 400 };

    const uninstall = topic === "app/uninstalled";
    const id = decimalId(uninstall ? body.id : body.shop_id);
    const shopDomain = domain(uninstall ? body.myshopify_domain : body.shop_domain);
    // Shopify can send a null myshopify_domain on uninstall. In that case
    // resolve the signed shop ID via the Partner API before any shop lookup.
    if (!id || (!shopDomain && !(uninstall && body.myshopify_domain === null)) ||
        (shopDomain && shopDomain !== headerDomain)) return { error: 400 };

    const shopifyShopId = "gid://shopify/Shop/" + id;
    const delivery = {
        topic, shopDomain, shopifyShopId, headerDomain, triggeredAt,
        deliveryKey: receiptKey(topic, shopifyShopId, "delivery", deliveryId),
    };

    if (uninstall) {
        if ("shop_id" in body || "shop_domain" in body || "customer" in body ||
            "data_request" in body || "orders_to_redact" in body ||
            "orders_requested" in body) return { error: 400 };
    } else if (topic === "shop/redact") {
        // Never accept another signed topic's payload as a shop erasure.
        if (Object.keys(body).some(key => key !== "shop_id" && key !== "shop_domain")) {
            return { error: 400 };
        }
    } else {
        const customer = customerFields(body, topic);
        if (!customer || "myshopify_domain" in body || "id" in body) return { error: 400 };
        delivery.customer = customer;
        // No signed event identifier on customers/redact. Identical signed
        // content must stay consumed even across reinstalls and header changes.
        delivery.key = receiptKey(topic, shopifyShopId, customer.requestId ||
            createHash("sha256").update(rawBody).digest("hex"));
    }
    return delivery;
}
