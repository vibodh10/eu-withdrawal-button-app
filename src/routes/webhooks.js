import { log } from "../lib/diagnostics.js";
import express from "express";
import { prisma } from "../lib/db.js";
import { recordDataAccess } from "../lib/dataAccessAudit.js";
import { hasNewerInstallation, markShopUninstalled } from "../lib/managedInstallation.js";
import { resolveLifecycle } from "../lib/webhookLifecycle.js";
import { receiptKey, verifyDelivery } from "../lib/webhookVerification.js";

async function claim(tx, key, deliveryKey = null) {
    const result = await tx.webhookReceipt.createMany({
        data: [{ key, deliveryKey }], skipDuplicates: true,
    });
    return result.count === 1;
}

async function lockedShop(tx, delivery) {
    // Lock the signed domain and any existing owner of the unique Shopify GID.
    // Legacy installations may not have completed their first billing sync.
    const rows = await tx.$queryRaw`
        SELECT "id", "shopDomain", "shopifyShopId", "authVersion", "installedAt",
               "uninstalledAt", "lastTokenRefreshAt", "billingSyncedAt"
        FROM "Shop"
        WHERE "shopDomain" = ${delivery.shopDomain} OR "shopifyShopId" = ${delivery.shopifyShopId}
        ORDER BY "id" FOR UPDATE`;
    const shop = rows[0];
    if (rows.length > 1 || (shop && (shop.shopDomain !== delivery.shopDomain ||
        (shop.shopifyShopId && shop.shopifyShopId !== delivery.shopifyShopId)))) {
        return { error: 400 };
    }
    return { shop };
}

export async function deleteShopForGdpr({ tx, shop }) {
    const deleted = await tx.withdrawalRequest.deleteMany({ where: { shopId: shop.id } });
    await recordDataAccess({
        db: tx, shopId: shop.id, action: "SHOP_DATA_REDACTED",
        recordId: shop.id, recordCount: deleted.count, actorType: "SHOPIFY_WEBHOOK",
        reason: "Verified Shopify shop/redact webhook",
    });
    await tx.shop.delete({ where: { id: shop.id } });
    return true;
}

async function flagRedaction(tx, shop, delivery, reason) {
    await recordDataAccess({
        db: tx, shopId: shop.id, actorType: "SHOPIFY_WEBHOOK",
        action: "CUSTOMER_REDACTION_REVIEW", recordId: delivery.deliveryKey, reason,
    });
}

async function customerPrivacy(tx, shop, delivery) {
    const { customer, triggeredAt, topic } = delivery;
    const selectors = [];
    // Match literal email addresses, including '%' and '_' in the local part.
    // Insensitive membership uses case folding without SQL pattern matching.
    if (customer.email) selectors.push({ customerEmail: { in: [customer.email], mode: "insensitive" } });
    if (customer.orderIds.length) selectors.push({ orderId: { in: customer.orderIds } });

    const audit = {
        db: tx, shopId: shop.id, actorType: "SHOPIFY_WEBHOOK",
        reason: "Verified Shopify " + topic + " webhook",
    };
    // Never broaden a query when Shopify has omitted an email or order ID.
    const where = {
        shopId: shop.id,
        createdAt: { lte: new Date(Math.min(Date.now(), triggeredAt.getTime())) },
        OR: selectors,
    };
    if (topic === "customers/redact") {
        // Before receipts, the audit only identified the shop. A redelivery
        // of one of those bodies must not erase later withdrawals, even if
        // the unsigned timestamp was changed. Escalate the uncertain portion.
        const legacy = await tx.dataAccessAudit.findFirst({
            where: {
                shopId: shop.id, actorType: "SHOPIFY_WEBHOOK",
                action: "CUSTOMER_DATA_REDACTED", recordId: null,
            },
            orderBy: { createdAt: "asc" }, select: { createdAt: true },
        });
        if (legacy && legacy.createdAt < where.createdAt.lte) {
            where.createdAt.lte = legacy.createdAt;
            await flagRedaction(tx, shop, delivery, "Earlier redaction predates delivery receipts");
        }
        const deleted = selectors.length
            ? await tx.withdrawalRequest.deleteMany({ where })
            : { count: 0 };
        await recordDataAccess({
            ...audit, action: "CUSTOMER_DATA_REDACTED", recordCount: deleted.count,
            recordId: delivery.key,
        });
        return;
    }

    // The webhook is an acknowledgement channel. Leave an actionable list of
    // local references for secure fulfilment to the verified owner, never PII
    // in the response or a second copy of the withdrawal data.
    const matches = selectors.length
        ? await tx.withdrawalRequest.findMany({ where, select: { id: true } })
        : [];
    await recordDataAccess({
        ...audit, action: "CUSTOMER_DATA_REQUESTED", recordId: customer.requestId,
        recordCount: matches.length,
    });
    if (matches.length) {
        await tx.dataAccessAudit.createMany({
            data: matches.map(row => ({
                shopId: shop.id, actorType: "SHOPIFY_WEBHOOK",
                action: "CUSTOMER_DATA_REQUEST_MATCH", recordId: row.id,
                reason: "Shopify data request " + customer.requestId,
            })),
        });
    }
}

async function processDelivery(tx, delivery) {
    const { shop, error } = await lockedShop(tx, delivery);
    if (error) return error;

    if (delivery.occurredAt && hasNewerInstallation(shop, delivery.occurredAt)) {
        // A fresh delivery with an older timeline can indicate Partner API lag.
        // Don't consume its ID until the current event is available.
        return hasNewerInstallation(shop, delivery.triggeredAt) ? 200 : 503;
    }

    if (!await claim(tx, delivery.key, delivery.deliveryKey)) {
        if (shop && delivery.topic === "customers/redact") {
            const previous = await tx.webhookReceipt.findUnique({ where: { key: delivery.key } });
            const day = new Date().toISOString().slice(0, 10);
            if (previous && previous.deliveryKey !== delivery.deliveryKey &&
                await claim(tx, receiptKey("review", delivery.key, day), delivery.deliveryKey)) {
                // A new legitimate email-only erasure can be byte-identical to
                // an old one. Coalesce unsigned ID changes into one daily review.
                await flagRedaction(tx, shop, delivery, "Identical signed redaction with a different delivery ID");
            }
        }
        return 200;
    }

    if (delivery.topic === "app/uninstalled") {
        await markShopUninstalled({
            prisma: tx, shopDomain: delivery.shopDomain, shopifyShopId: delivery.shopifyShopId,
            uninstalledAt: delivery.occurredAt, observedShop: shop || null,
        });
    } else if (delivery.topic === "shop/redact") {
        // A missed or reordered uninstall must not recreate the erased shop.
        await claim(tx, delivery.uninstallKey);
        if (shop) await deleteShopForGdpr({ tx, shop });
    } else if (shop) {
        await customerPrivacy(tx, shop, delivery);
    }
    return 200;
}

const privacyTopics = ["customers/redact", "customers/data_request", "shop/redact"];

export function createWebhookHandler(route, { database = prisma, partnerQuery } = {}) {
    return async (req, res) => {
        try {
            const topic = route === "gdpr" ? req.headers["x-shopify-topic"] : route;
            let delivery = verifyDelivery(req, topic);
            if (delivery.error) return res.sendStatus(delivery.error);
            if (route === "gdpr" && !privacyTopics.includes(topic)) return res.sendStatus(400);

            const duplicate = await database.webhookReceipt.findUnique({
                where: { deliveryKey: delivery.deliveryKey }, select: { key: true },
            });
            if (duplicate) return res.sendStatus(200);

            if (!delivery.customer) {
                delivery = await resolveLifecycle(delivery, partnerQuery);
                if (!delivery) return res.sendStatus(200);
                if (delivery.error) return res.sendStatus(delivery.error);
            }
            const status = await database.$transaction(tx => processDelivery(tx, delivery));
            return res.sendStatus(status);
        } catch (error) {
            log.webhookFailed(error);
            return res.sendStatus(503);
        }
    };
}

export const webhookRouter = express.Router();
for (const topic of ["app/uninstalled", ...privacyTopics, "gdpr"]) {
    webhookRouter.post("/" + topic, createWebhookHandler(topic));
}
