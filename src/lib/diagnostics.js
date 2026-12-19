import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const requestIds = new AsyncLocalStorage();

// Redact by omission. Never stringify an error, enumerate it, call getters,
// inspect causes or accept arbitrary context, even from a trusted SDK.
const knownCodes = new Set([
    "ERR_JWT_EXPIRED", "ERR_JWT_INVALID", "ERR_JWT_CLAIM_VALIDATION_FAILED",
    "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JWS_INVALID",
    "SHOPIFY_PRICING_STATE_CHANGED", "ShopifyAuthStateChangedError",
    "ShopifyTokenRefreshInProgressError", "ShopifyTokenExchangeError",
    "PrismaClientInitializationError", "PrismaClientValidationError",
    "P1000", "P1001", "P1002", "P2002", "P2024", "P2025", "P2034",
    "EADDRINUSE", "EACCES", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT",
    "ENOTFOUND", "EAI_AGAIN", "EAUTH", "ETLS", "ESOCKET", "ECONNECTION",
    "SMTP_SETTINGS_INVALID", "SMTP_PASSWORD_REQUIRED", "SMTP_PORT_REJECTED",
    "SMTP_DESTINATION_REJECTED", "SMTP_NOT_VERIFIED", "SMTP_DELIVERY_FAILED",
    "SMTP_VERIFICATION_TIMEOUT", "SMTP_GLOBAL_RATE_LIMIT", "SMTP_SHOP_RATE_LIMIT",
    "SMTP_CONCURRENCY_LIMIT", "ABUSE_CONTEXT_INVALID", "ABUSE_CONFIG_INVALID",
    "ABUSE_RATE_LIMITED", "ABUSE_CONCURRENCY_LIMITED", "EMAIL_DELIVERY_DISABLED",
    "EMAIL_DELIVERY_ALREADY_PROCESSED", "entity.parse.failed", "entity.too.large",
    "request.aborted", "request.size.invalid", "encoding.unsupported",
]);

function diagnosticValue(object, key) {
    try {
        // http-errors (used by body-parser) sets 413 and 415 on the
        // immediate prototype. Only accept data properties on either.
        const descriptor = Object.getOwnPropertyDescriptor(object, key) ??
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(object), key);
        return descriptor?.value;
    } catch {
        return undefined;
    }
}

export function diagnosticCode(error) {
    for (const key of ["code", "name", "type"]) {
        const value = diagnosticValue(error, key);
        if (knownCodes.has(value)) return value;
    }
    return undefined;
}

// Only this module constructs log records. Each public operation has a closed
// set of fields. Unknown values cannot introduce new keys or free-form text.
function write(level, event, fields) {
    const line = JSON.stringify({
        time: new Date().toISOString(), level, event,
        requestId: requestIds.getStore(), ...fields,
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
}

const failure = event => error => write("error", event, { code: diagnosticCode(error) });
const info = event => () => write("info", event);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export const log = Object.freeze({
    listening: port => write("info", "server.listening", { port: count(port) }),
    healthFailed: failure("health.failed"),
    oauthBlocked: () => write("warn", "oauth.blocked"),
    oauthStartFailed: failure("oauth.start.failed"),
    oauthValidated: info("oauth.validated"),
    tokenExchanged: info("oauth.exchanged"),
    oauthCallbackFailed: failure("oauth.callback.failed"),
    sessionFailed: failure("session.verify.failed"),
    installFailed: failure("installation.failed"),
    proxyFailed: failure("proxy.validation.failed"),
    webhookFailed: failure("webhook.failed"),
    billingFailed: failure("billing.sync.failed"),
    reconcileFailed: failure("billing.reconcile.failed"),
    requestsFailed: failure("requests.list.failed"),
    setupFailed: failure("setup.status.failed"),
    updateFailed: failure("requests.update.failed"),
    exportFailed: failure("requests.export.failed"),
    customerDeleteFailed: failure("customer.delete.failed"),
    dpaFailed: failure("dpa.accept.failed"),
    dpaAvailability: (checked, affected) => write(affected ? "warn" : "info", "dpa.availability", {
        checked: count(checked), affected: count(affected),
    }),
    languageFailed: failure("language.update.failed"),
    requestDeleteFailed: failure("requests.delete.failed"),
    pageFailed: failure("setup.page.failed"),
    settingsFailed: failure("settings.save.failed"),
    smtpLoadFailed: failure("smtp.load.failed"),
    smtpStatusFailed: failure("smtp.status.failed"),
    smtpTestFailed: failure("smtp.test.failed"),
    smtpDisconnectFailed: failure("smtp.disconnect.failed"),
    domainCreateFailed: failure("domain.create.failed"),
    domainGetFailed: failure("domain.get.failed"),
    domainVerifyFailed: failure("domain.verify.failed"),
    senderFailed: failure("domain.sender.failed"),
    domainRemoveFailed: failure("domain.remove.failed"),
    submission: info("withdrawal.submission"),
    orderFailed: failure("withdrawal.order.failed"),
    confirmationFailed: failure("withdrawal.confirmation.failed"),
    submissionFailed: failure("withdrawal.failed"),
    submissionReleaseFailed: failure("withdrawal.release.failed"),
    proxySettingsFailed: failure("proxy.settings.failed"),
    emailSent: info("email.sent"),
    emailFailed: failure("email.failed"),
    domainDeliveryFailed: failure("email.domain.failed"),
    emailRecordFailed: failure("email.record.failed"),
    emailReleaseFailed: failure("email.release.failed"),
    cronUnavailable: failure("cron.configuration.missing"),
    refreshed: info("token.refreshed"),
    refreshFailed: failure("token.refresh.failed"),
    tokenCronFailed: failure("cron.refresh.failed"),
    pricingCronFailed: failure("cron.pricing.failed"),
    cleanupFailed: failure("cron.cleanup.failed"),
    cleaned: deleted => write("info", "cron.cleanup", { deleted: count(deleted) }),
    pricingSummary: (checked, failed) => write(failed ? "error" : "info", "pricing.summary", {
        checked: count(checked), failed: count(failed),
    }),
    pricingResult: (index, entitlement, historicalPaidActivation) => write("info", "pricing.result", {
        index: count(index),
        entitlement: ["PAID", "GRANDFATHERED_FREE", "PAYMENT_REQUIRED"].includes(entitlement)
            ? entitlement : undefined,
        historicalPaidActivation: historicalPaidActivation === true,
    }),
    pricingConfig: (paidHandles, maxAgeMs, staleAfterMs, intervalMs) => write("info", "pricing.config", {
        paidHandles: count(paidHandles), maxAgeMs: count(maxAgeMs),
        staleAfterMs: count(staleAfterMs), intervalMs: count(intervalMs),
    }),
    sdkWarning: () => write("warn", "shopify.sdk.warning"),
    sdkError: failure("shopify.sdk.error"),
});

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
// Express route templates only. Never fall back to the original URL, path,
// baseUrl, forwarded headers or request IDs supplied by the caller.
const routes = new Set([
    "/", "/health", "/auth", "/auth/callback", "/me", "/requests", "/requests/:id",
    "/setup/status", "/analytics/summary", "/export.csv", "/settings", "/delete-customer",
    "/dpa/accept", "/admin-locale", "/setup/withdrawal-page", "/smtp", "/smtp/test",
    "/resend-domain", "/resend-domain/verify", "/resend-domain/sender", "/status",
    "/manage", "/sync", "/refresh-shopify-tokens", "/reconcile-shopify-pricing",
    "/cleanup", "/withdrawal-request", "/app/uninstalled", "/customers/redact",
    "/customers/data_request", "/shop/redact", "/gdpr",
]);

export function requestDiagnostics(req, res, next) {
    const id = randomUUID();
    const start = performance.now();
    res.setHeader("X-Request-Id", id);
    function complete() {
        res.off("finish", complete);
        res.off("close", complete);
        const route = req.route?.path;
        write("info", res.writableFinished ? "http.completed" : "http.aborted", {
            requestId: id,
            method: methods.has(req.method) ? req.method : "OTHER",
            route: routes.has(route) ? route : "unmatched",
            status: res.headersSent ? count(res.statusCode) : undefined,
            durationMs: Math.round(performance.now() - start),
        });
    }
    res.once("finish", complete);
    res.once("close", complete);
    requestIds.run(id, next);
}

// Express 4 does not forward rejected promises to its error middleware.
export function handled(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// Keep all four arguments so Express handles parser and routing failures here.
// Its default handler can print the full exception even in production.
export function requestFailure(error, req, res, _next) {
    const status = diagnosticValue(error, "status") ?? diagnosticValue(error, "statusCode");
    const client = Number.isInteger(status) && status >= 400 && status < 500;
    write("error", "http.failed", { code: diagnosticCode(error) });
    if (res.headersSent || res.destroyed) return res.destroy();
    return res.status(client ? status : 500).json({
        error: client ? "Invalid request." : "Internal server error.",
    });
}
