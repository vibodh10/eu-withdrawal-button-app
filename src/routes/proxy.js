import { dpaState } from "../lib/dpa.js";
import { log } from "../lib/diagnostics.js";
import express from "express";
import { nanoid } from "nanoid";

import { verifyAppProxy } from "../middleware/verifyAppProxy.js";
import { getValidOfflineToken } from "../lib/offlineTokens.js";
import { shopify } from "../lib/shopify.js";
import { prisma } from "../lib/db.js";
import {
    recordDataAccess
} from "../lib/dataAccessAudit.js";
import {
    abuseProtection,
    isAbuseProtectionError,
} from "../lib/abuseProtection.js";
import {
    buildWithdrawalSubmissionKey,
    findExistingWithdrawalRequest,
} from "../lib/withdrawalIdempotency.js";
import {
    hasAppEntitlement,
    hasPaidEntitlement,
} from "../lib/entitlements.js";
import {
    sendVerifiedWithdrawalConfirmation,
} from "../lib/withdrawalConfirmation.js";

export const proxyRouter = express.Router();

proxyRouter.use(verifyAppProxy);
proxyRouter.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
});

function normalizeEmail(value) {
    return String(value || "")
        .trim()
        .toLowerCase();
}

function normalizeOrderNumber(value) {
    return String(value || "")
        .trim()
        .replace(/^#/, "")
        .toLowerCase();
}

function isValidEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function orderVerificationFailed(res) {
    return res.status(422).json({
        error:
            "We could not verify the order details provided. Check the order number and email address and try again.",
    });
}

function withdrawalUnavailable(res) {
    return res.status(403).json({
        code: "WITHDRAWAL_UNAVAILABLE",
        error: "This form is unavailable. Contact the merchant directly to withdraw.",
    });
}

// A signed proxy URL identifies the shop. It conveys no acceptance. Do this
// small indexed read before parsing, normalizing or hashing any customer data.
async function checkSubmissionDpa(req, res, next) {
    try {
        const shop = await prisma.shop.findUnique({
            where: { shopDomain: req.shopDomain },
            select: { id: true, uninstalledAt: true, dpaAcceptedAt: true },
        });
        if (!shop || shop.uninstalledAt) {
            return res.status(404).json({ error: "Shop is not installed." });
        }
        if (!dpaState(shop).current) return withdrawalUnavailable(res);
        req.submissionShopId = shop.id;
        return next();
    } catch (error) {
        log.submissionFailed(error);
        return res.status(503).json({ error: "Temporary server issue. Please try again in a few minutes." });
    }
}

proxyRouter.post(
    "/withdrawal-request",
    checkSubmissionDpa,
    express.json({ limit: "2mb" }),
    express.urlencoded({ extended: true }),
    async (req, res) => {
        let submissionLeaseId = null;
        try {
            const {
                customerEmail,
                customerName,
                orderNumber,
                reason,
                locale,
            } = req.body ?? {};

            const cleanCustomerEmail =
                normalizeEmail(customerEmail);

            const cleanCustomerName =
                String(customerName || "").trim();

            const cleanOrderNumber =
                String(orderNumber || "").trim();

            const cleanReason =
                String(reason || "").trim();

            const cleanLocale =
                String(locale || "")
                    .trim()
                    .toLowerCase();

            if (
                !cleanCustomerEmail ||
                !cleanCustomerName ||
                !cleanOrderNumber
            ) {
                return res.status(400).json({
                    error:
                        "Customer name, email address and order number are required.",
                });
            }

            if (
                !isValidEmail(cleanCustomerEmail) ||
                cleanCustomerEmail.length > 254 ||
                cleanCustomerName.length > 120 ||
                cleanOrderNumber.length > 64 ||
                cleanReason.length > 2000 ||
                cleanLocale.length > 10
            ) {
                return res.status(400).json({
                    error: "Invalid submission details.",
                });
            }

            try {
                // This durable reservation is intentionally before token
                // refresh, full shop and duplicate lookup, Shopify GraphQL, and writes.
                // Replays consume budget too; idempotency is not a substitute
                // for abuse control.
                submissionLeaseId =
                    await abuseProtection.acquireSubmission({
                        // Set only by successful app-proxy verification.
                        shopDomain: req.shopDomain,
                        recipient: cleanCustomerEmail,
                    });
            } catch (error) {
                if (
                    isAbuseProtectionError(error) &&
                    [
                        "ABUSE_RATE_LIMITED",
                        "ABUSE_CONCURRENCY_LIMITED",
                    ].includes(error.code)
                ) {
                    res.set(
                        "Retry-After",
                        String(error.retryAfterSeconds)
                    );
                    return res.status(429).json({
                        error:
                            "Too many withdrawal requests. Please try again later.",
                        code: error.code,
                    });
                }
                throw error;
            }

            const shop =
                await prisma.shop.findUnique({
                    where: {
                        // Comes only from the verified Shopify app proxy.
                        shopDomain: req.shopDomain,
                    },
                });

            if (!shop || shop.uninstalledAt) {
                return res.status(404).json({
                    error: "Shop is not installed.",
                });
            }

            // Recheck the current record after body parsing and reservation.
            if (shop.id !== req.submissionShopId || !dpaState(shop).current) {
                return withdrawalUnavailable(res);
            }

            if (!hasAppEntitlement(shop)) {
                return res.status(402).json({
                    error: "The merchant must activate a paid app plan.",
                    code: "PAYMENT_REQUIRED",
                });
            }

            // This shortcut requires both the order number and the email from
            // the already verified record, so it does not expose order
            // existence based on a guessed order number alone. The unique key
            // below remains authoritative for concurrent races.
            const existingRequest =
                await findExistingWithdrawalRequest(
                    prisma,
                    shop.id,
                    cleanOrderNumber,
                    cleanCustomerEmail
                );

            if (existingRequest) {
                return res.status(200).json({
                    ok: true,
                    reference: existingRequest.publicReference,
                    status: existingRequest.status,
                    duplicate: true,
                    message:
                        "A withdrawal request for this order has already been recorded.",
                });
            }

            log.submission();

            let order;
            let verifiedOrderEmail;
            let verificationStatus = "UNVERIFIED";

            try {
                const accessToken =
                    await getValidOfflineToken(shop);

                const client =
                    new shopify.clients.Graphql({
                        session: {
                            shop: shop.shopDomain,
                            accessToken,
                        },
                    });

                const orderNumberForSearch =
                    cleanOrderNumber.replace(/^#/, "");

                const response = await client.request(
                    `
                                query VerifyOrder($query: String!) {
                                  orders(first: 2, query: $query) {
                                    nodes {
                                      id
                                      name
                                      createdAt
                                      cancelledAt
                                      test
                                      email
                                    }
                                  }
                                }
                              `,
                    {
                        variables: {
                            query: `name:${JSON.stringify(
                                `#${orderNumberForSearch}`
                            )}`,
                        },
                    }
                );

                const possibleOrders =
                    response?.data?.orders?.nodes ?? [];

                /*
 * Access to Order.email is protected customer data.
 * Record every successful retrieval before using it.
 */

                const foundOrder =
                    possibleOrders.find((candidate) => {
                        return (
                            normalizeOrderNumber(
                                candidate.name
                            ) ===
                            normalizeOrderNumber(
                                cleanOrderNumber
                            )
                        );
                    });

                if (
                    !foundOrder ||
                    foundOrder.test === true ||
                    foundOrder.cancelledAt
                ) {
                    return orderVerificationFailed(res);
                }

                const shopifyOrderEmail =
                    normalizeEmail(foundOrder.email);

                if (
                    !shopifyOrderEmail ||
                    !isValidEmail(shopifyOrderEmail)
                ) {
                    return orderVerificationFailed(res);
                }

                /*
                 * The submitted email MUST exactly match
                 * the email Shopify has for this order.
                 *
                 * We only normalise case and surrounding
                 * whitespace. Do not perform Gmail-specific
                 * '+' or '.' transformations.
                 */
                if (
                    cleanCustomerEmail !==
                    shopifyOrderEmail
                ) {
                    return orderVerificationFailed(res);
                }

                await recordDataAccess({
                    shopId: shop.id,
                    action:
                        "SHOPIFY_CUSTOMER_DATA_READ",
                    recordId:
                    foundOrder.id,
                    recordCount: 1,
                    actorType:
                        "SYSTEM",
                    reason:
                        "Withdrawal order ownership verification",
                });

                order = foundOrder;
                verifiedOrderEmail = shopifyOrderEmail;

                const orderDate =
                    new Date(order.createdAt);

                const orderDateMs =
                    orderDate.getTime();

                if (Number.isNaN(orderDateMs)) {
                    return res.status(503).json({
                        error:
                            "We could not verify the order date. Please try again later.",
                    });
                }

                const diffDays =
                    (Date.now() - orderDateMs) /
                    86_400_000;

                const withdrawalDays =
                    hasPaidEntitlement(shop)
                        ? shop.withdrawalDays || 14
                        : 14;

                /*
 * The submitted email has been verified
 * against Shopify Order.email before this
 * record is created.
 */
                verificationStatus =
                    diffDays > withdrawalDays
                        ? "EXPIRED"
                        : "VERIFIED";
            } catch (error) {
                log.orderFailed(error);

                return res.status(503).json({
                    error:
                        "We could not verify the order. Please try again later.",
                });
            }

            /*
             * Temporary duplicate protection:
             * one recorded request per shop and Shopify order.
             */
            const submissionKey =
                buildWithdrawalSubmissionKey(
                    shop.shopDomain,
                    order.id
                );

            const publicReference =
                `WD-${nanoid(10).toUpperCase()}`;

            let requestRecord;

            try {
                requestRecord =
                    await prisma.withdrawalRequest.create({
                        data: {
                            shopId: shop.id,
                            publicReference,

                            customerEmail:
                            verifiedOrderEmail,

                            customerName:
                            cleanCustomerName,

                            orderNumber: order.name,
                            orderId: order.id,

                            verificationStatus,

                            reason:
                                cleanReason || null,

                            locale:
                                cleanLocale ||
                                shop.locale ||
                                "en",

                            legalCopyVersion:
                                process.env
                                    .LEGAL_COPY_VERSION ||
                                "v1",

                            metadataJson:
                                JSON.stringify({
                                    source:
                                        "SHOPIFY_APP_PROXY",

                                    verifiedShopDomain:
                                    req.shopDomain,

                                    orderNumberVerified:
                                        true,

                                    customerEmailVerified:
                                        true,

                                    verificationMethod:
                                        "SHOPIFY_ORDER_EMAIL_MATCH",

                                    confirmationEmail:
                                        "SERVER_CONTROLLED",
                                }),

                            submissionKey,
                            emailStatus: "PENDING",
                        },
                    });
            } catch (error) {
                /*
                 * The unique submissionKey prevents two requests
                 * for the same order from creating two records.
                 */
                if (error?.code === "P2002") {
                    const existingRequest =
                        await prisma.withdrawalRequest
                            .findUnique({
                                where: {
                                    submissionKey,
                                },
                                select: {
                                    publicReference: true,
                                    status: true,
                                    emailStatus: true,
                                },
                            });

                    if (existingRequest) {
                        return res.status(200).json({
                            ok: true,

                            reference:
                            existingRequest
                                .publicReference,

                            status:
                            existingRequest.status,

                            duplicate: true,

                            message:
                                "A withdrawal request for this order has already been recorded.",
                        });
                    }
                }

                throw error;
            }

            try {
                await sendVerifiedWithdrawalConfirmation({
                    shop,
                    withdrawalRequest: requestRecord,
                    verifiedOrderEmail,
                });
            } catch (error) {
                // The withdrawal is already durably recorded. Delivery state
                // is persisted by the guarded email path; never roll back the
                // withdrawal because a confirmation could not be sent.
                log.confirmationFailed(error);
            }

            return res.status(201).json({
                ok: true,
                reference: publicReference,
                status: requestRecord.status,

                message:
                    "Your withdrawal request has been verified and recorded. The merchant will review the request and contact you if necessary.",
            });
        } catch (error) {
            log.submissionFailed(error);

            const isDatabaseError =
                error?.name ===
                "PrismaClientInitializationError" ||
                typeof error?.message === "string" && error.message.includes(
                    "Can't reach database server"
                );

            return res
                .status(
                    isDatabaseError ? 503 : 500
                )
                .json({
                    error: isDatabaseError
                        ? "Temporary server issue. Please try again in a few minutes."
                        : "Could not create withdrawal request.",
                });
        } finally {
            if (submissionLeaseId) {
                try {
                    await abuseProtection.release(submissionLeaseId);
                } catch (error) {
                    log.submissionReleaseFailed(error);
                }
            }
        }
    }
);

proxyRouter.get(
    "/settings",
    async (req, res) => {
        try {
            const shopDomain =
                req.shopDomain;

            const shop =
                await prisma.shop.findUnique({
                    where: {
                        shopDomain,
                    },
                });

            if (!shop || shop.uninstalledAt) {
                return res.json({
                    withdrawalDays: 14,
                    legalPageUrl: null,
                    privacyPageUrl: null,
                    supportEmail: null,
                    showPoweredBy: true,
                    poweredByText:
                        "Powered by GL6",

                    withdrawalAvailable: false,
                    emailConfirmationsEnabled: false,
                });
            }

            const withdrawalAvailable = dpaState(shop).current;
            const isPro =
                hasPaidEntitlement(shop);

            const defaultFreeLanguages = [
                "en",
                "de",
            ];

            let enabledLanguages =
                defaultFreeLanguages;

            try {
                enabledLanguages =
                    shop.enabledLanguages
                        ? JSON.parse(
                            shop.enabledLanguages
                        )
                        : defaultFreeLanguages;
            } catch {
                enabledLanguages =
                    defaultFreeLanguages;
            }

            if (
                !Array.isArray(
                    enabledLanguages
                ) ||
                enabledLanguages.length === 0
            ) {
                enabledLanguages =
                    defaultFreeLanguages;
            }

            // Free users: English plus one additional language.
            if (!isPro) {
                if (
                    !enabledLanguages.includes(
                        "en"
                    )
                ) {
                    enabledLanguages = [
                        "en",
                        ...enabledLanguages,
                    ];
                }

                enabledLanguages = [
                    ...new Set(
                        enabledLanguages
                    ),
                ].slice(0, 2);
            }

            let defaultLanguage =
                shop.locale || "en";

            if (
                !enabledLanguages.includes(
                    defaultLanguage
                )
            ) {
                defaultLanguage =
                    enabledLanguages.includes(
                        "en"
                    )
                        ? "en"
                        : enabledLanguages[0];
            }

            return res.json({
                withdrawalDays:
                    isPro
                        ? shop.withdrawalDays ||
                        14
                        : 14,

                legalPageUrl:
                    shop.legalPageUrl || null,

                privacyPageUrl:
                    shop.privacyPageUrl || null,

                supportEmail:
                    shop.supportEmail || null,

                showPoweredBy: !isPro,
                poweredByText:
                    "Powered by GL6",

                defaultLanguage,
                enabledLanguages,
                isPro,

                // Verified submissions trigger the server-controlled
                // confirmation email flow.
                withdrawalAvailable,
                emailConfirmationsEnabled: withdrawalAvailable,
            });
        } catch (error) {
            log.proxySettingsFailed(error);

            return res.status(500).json({
                error:
                    "Could not load settings",

                withdrawalDays: 14,
                legalPageUrl: null,
                privacyPageUrl: null,
                supportEmail: null,
                showPoweredBy: true,
                poweredByText:
                    "Powered by GL6",

                withdrawalAvailable: false,
                emailConfirmationsEnabled: false,
            });
        }
    }
);
