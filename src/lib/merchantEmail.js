import { smtpMessage, SMTP_DELIVERY_ERROR } from "../../shared/smtpMessages.js";
import { log } from "./diagnostics.js";
import nodemailer from "nodemailer";
import { Resend } from "resend";

import { checkServerIdentity } from "node:tls";
import { prisma } from "./db.js";
import { readSmtpPassword, smtpSnapshot, validateSmtpConnection } from "./smtpSettings.js";
import { sendEmail as sendGl6Email } from "./email.js";
import {
    resolvePublicSmtpDestination,
    SmtpSecurityError,
} from "./smtpSecurity.js";
import {
    assertEmailDeliveryEnabled,
    EmailDeliveryDisabledError,
    guardedEmailDelivery,
} from "./emailDeliveryGuard.js";
import {
    abuseProtection,
    executeProtectedEmail,
    isAbuseProtectionError,
} from "./abuseProtection.js";
import { hasPaidEntitlement } from "./entitlements.js";

const resend = new Resend(process.env.RESEND_API_KEY);

async function buildMerchantTransport(
    shop,
    {
        lookup,
        transportFactory = nodemailer.createTransport,
        passwordResolver = readSmtpPassword,
    } = {}
) {
    // Use the same immutable connection identity across async DNS, password
    // authentication and certificate checks, including for literal IP hosts.
    const connection = Object.freeze({
        id: shop.id, smtpHost: shop.smtpHost, smtpPort: shop.smtpPort,
        smtpSecure: shop.smtpSecure, smtpUsername: shop.smtpUsername,
        smtpPasswordEncrypted: shop.smtpPasswordEncrypted,
    });
    const host = validateSmtpConnection(connection);

    const destination =
        await resolvePublicSmtpDestination(
            host,
            lookup ? { lookup } : undefined
        );

    const transportOptions = {
        host: destination.address,
        port: Number(connection.smtpPort),
        secure: connection.smtpSecure,
        requireTLS: !connection.smtpSecure,
        ignoreTLS: false,
        opportunisticTLS: false,
        forceAuth: true,
        tls: {
            ...(destination.servername ? { servername: destination.servername } : {}),
            minVersion: "TLSv1.2",
            rejectUnauthorized: true,
            checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
        },

        auth: {
            user: connection.smtpUsername,
            pass: passwordResolver(connection),
        },

        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
    };

    return transportFactory(transportOptions);
}

export async function verifyMerchantSmtp(
    shop,
    {
        verificationTimeoutMs = 10_000,
        ...transportOptions
    } = {}
) {
    const transporter =
        await buildMerchantTransport(
            shop,
            transportOptions
        );

    let timeout;

    try {
        await Promise.race([
            transporter.verify(),
            new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    reject(
                        new SmtpSecurityError(
                            "SMTP_VERIFICATION_TIMEOUT",
                            "SMTP verification timed out."
                        )
                    );
                }, verificationTimeoutMs);

                timeout.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timeout);
        transporter.close?.();
    }

    return true;
}

export async function sendCustomerConfirmation({
                                                   shop,
                                                   to,
                                                   subject,
                                                   html,
                                                   withdrawalRequestId,
                                               }, {
                                                   resendClient = resend,
                                                   smtpTransportOptions,
                                                   database = prisma,
                                                   protection = abuseProtection,
                                                   gl6Sender = sendGl6Email,
                                               } = {}) {
    const merchantName =
        shop.brandingName ||
        shop.shopDomain ||
        "Withdrawal Requests";

    const merchantReplyTo =
        shop.supportEmail ||
        shop.merchantNotification ||
        process.env.FROM_EMAIL;

    const paidEntitlement = hasPaidEntitlement(shop);

    if (
        paidEntitlement &&
        shop.emailDeliveryMethod ===
        "RESEND_DOMAIN" &&
        shop.resendDomainStatus ===
        "verified" &&
        shop.resendFromEmail
    ) {
        try {
            const fromName =
                shop.resendFromName ||
                merchantName;

            const data =
                await executeProtectedEmail({
                    shopDomain: shop.shopDomain,
                    recipient: to,
                    provider: "RESEND_DOMAIN",
                    withdrawalRequestId,
                    protection,
                    deliveryOperation: async () => {
                        const { data, error } =
                            await guardedEmailDelivery(
                                () => resendClient.emails.send({
                                from:
                                    `${fromName} ` +
                                    `<${shop.resendFromEmail}>`,
                                to,
                                subject,
                                html,
                                replyTo:
                                merchantReplyTo,
                                })
                            );
                        if (error) {
                            throw new Error(
                                "Verified-domain email failed"
                            );
                        }
                        return data;
                    },
                });

            return data;
        } catch (error) {
            if (error instanceof EmailDeliveryDisabledError) {
                throw error;
            }
            if (isAbuseProtectionError(error)) {
                throw error;
            }

            log.domainDeliveryFailed(error);
        }
    }

    if (
        paidEntitlement &&
        shop.emailDeliveryMethod === "SMTP" &&
        shop.smtpEnabled
    ) {
        try {
            const fromEmail =
                shop.smtpFromEmail ||
                shop.smtpUsername;

            const fromName =
                shop.smtpFromName ||
                merchantName;

            return await executeProtectedEmail({
                shopDomain: shop.shopDomain,
                recipient: to,
                provider: "SMTP",
                withdrawalRequestId,
                protection,
                deliveryOperation: async () => {
                    assertEmailDeliveryEnabled();
                    if (!shop.smtpVerifiedAt) {
                        throw new SmtpSecurityError("SMTP_NOT_VERIFIED", "Save and test the SMTP connection first.");
                    }
                    const transporter =
                        await buildMerchantTransport(
                            shop,
                            smtpTransportOptions
                        );
                    try {
                        return await guardedEmailDelivery(
                            () => transporter.sendMail({
                                from: `"${fromName}" <${fromEmail}>`,
                                to, subject, html, replyTo: merchantReplyTo,
                            })
                        );
                    } finally {
                        transporter.close?.();
                    }
                },
            });
        } catch (error) {
            if (error instanceof EmailDeliveryDisabledError) {
                throw error;
            }
            if (isAbuseProtectionError(error)) {
                throw error;
            }

            // Show authentication and TLS failures in Settings without saving
            // server replies. A stale attempt must not affect a newer setup.
            if (shop.smtpVerifiedAt && (error instanceof SmtpSecurityError ||
                ["EAUTH", "ETLS", "ESOCKET"].includes(error.code))) {
                try {
                    await database.shop.updateMany({
                        where: { ...smtpSnapshot(shop), emailDeliveryMethod: "SMTP" },
                        data: {
                            smtpLastError: error instanceof SmtpSecurityError
                                ? smtpMessage(error.message) : SMTP_DELIVERY_ERROR,
                            // A socket error can be temporary. The next attempt
                            // still requires a fully authenticated TLS channel.
                            ...(error.code === "ESOCKET" ? {} : { smtpVerifiedAt: null }),
                        },
                    });
                } catch (statusError) {
                    log.smtpStatusFailed(statusError);
                }
            }
            // No alternate provider or raw SMTP replies on a failed attempt.
            if (error instanceof SmtpSecurityError) throw error;
            throw new SmtpSecurityError("SMTP_DELIVERY_FAILED", SMTP_DELIVERY_ERROR);
        }
    }

    return gl6Sender({
        to,
        subject,
        html,
        from:
            `${merchantName} via GL6 ` +
            `<${process.env.FROM_EMAIL}>`,
        replyTo:
        merchantReplyTo,
    }, {
        protection,
        deliveryContext: {
            shopDomain: shop.shopDomain,
            withdrawalRequestId,
        },
    });
}
