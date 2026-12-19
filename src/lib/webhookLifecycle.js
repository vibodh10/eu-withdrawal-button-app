import { normalizeShopDomain } from "./blockedShops.js";
import { shopifyPartnerGraphql } from "./shopify.js";
import { receiptKey } from "./webhookVerification.js";

const DAY = 24 * 60 * 60 * 1000;

const RELATIONSHIPS = `
    query WebhookRelationship($appId: ID!, $shopId: ID!, $since: DateTime!, $until: DateTime!) {
        events(first: 2, orderBy: OCCURRED_AT_DESC, filter: {
            subjectId: $appId, shopId: $shopId,
            occurredAtMin: $since, occurredAtMax: $until,
            eventTypes: [RELATIONSHIP_INSTALLED, RELATIONSHIP_REACTIVATED, RELATIONSHIP_UNINSTALLED]
        }) {
            edges {
                node {
                    id eventType occurredAt
                    shop { id myshopifyDomain }
                    subject { ... on AppReference { id apiKey } }
                }
            }
        }
    }
`;

function partnerDomain(value) {
    if (typeof value !== "string") return null;
    return normalizeShopDomain(value.replace(/^https:\/\//i, "").replace(/\/$/, ""));
}

// Do this outside the database transaction. The Partner timeline works even
// after Shopify has revoked the app's offline credentials. Neither the signed
// shop snapshot nor the shop/redact body uniquely identifies an installation.
export async function resolveLifecycle(delivery, partnerQuery = shopifyPartnerGraphql, now = Date.now()) {
    const appId = process.env.SHOPIFY_PARTNER_APP_ID;
    const apiKey = process.env.SHOPIFY_API_KEY;
    if (!appId || !apiKey) throw new Error("Missing Shopify identity");

    const signal = AbortSignal.timeout(2500);
    const result = await partnerQuery(RELATIONSHIPS, {
        appId, shopId: delivery.shopifyShopId,
        since: new Date(now - 365 * DAY).toISOString(),
        until: new Date(now).toISOString(),
    }, {
        fetchImpl: (url, options) => fetch(url, { ...options, signal, redirect: "error" }),
    });
    const edges = result?.events?.edges;
    const event = edges?.[0]?.node;
    const shopDomain = partnerDomain(event?.shop?.myshopifyDomain);
    const occurredAt = new Date(event?.occurredAt);
    if (!Array.isArray(edges) || !event?.id || !shopDomain ||
        event.subject?.id !== appId || event.subject.apiKey !== apiKey ||
        event.shop.id !== delivery.shopifyShopId ||
        !event.occurredAt || !Number.isFinite(occurredAt.getTime()) || occurredAt > now ||
        (edges.length > 1 && !(new Date(edges[1]?.node?.occurredAt) < occurredAt))) {
        throw new Error("Unconfirmed Shopify relationship");
    }
    if (shopDomain !== delivery.headerDomain ||
        (delivery.shopDomain && delivery.shopDomain !== shopDomain)) return { error: 400 };

    // An older delivery arriving after a newer installation is a safe no-op.
    // A seemingly new uninstall missing from the timeline can be indexing lag.
    if (event.eventType !== "RELATIONSHIP_UNINSTALLED") {
        if (["RELATIONSHIP_INSTALLED", "RELATIONSHIP_REACTIVATED"].includes(event.eventType) &&
            delivery.triggeredAt <= occurredAt) return null;
        throw new Error("Shopify uninstall not confirmed");
    }
    // Do not attach a delayed delivery to a subsequent uninstall. Allow for
    // small differences in timestamp precision between the two Shopify APIs.
    if (delivery.triggeredAt.getTime() + 60_000 < occurredAt.getTime()) return null;
    if (delivery.topic === "shop/redact" && now - occurredAt.getTime() < 2 * DAY) {
        throw new Error("Shopify redaction window not reached");
    }

    // The same shop can legitimately send identical bytes on a later cycle.
    // Consume the authoritative relationship event, not just a header or body.
    return {
        ...delivery, shopDomain, occurredAt,
        key: receiptKey(delivery.topic, delivery.shopifyShopId, event.id),
        uninstallKey: receiptKey("app/uninstalled", delivery.shopifyShopId, event.id),
    };
}
