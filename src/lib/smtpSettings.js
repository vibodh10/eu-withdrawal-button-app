import { REENTER_SMTP_PASSWORD } from "../../shared/smtpMessages.js";
import { decryptSecret, encryptSecret, isBoundSecret } from "./encryption.js";
import { isAllowedSmtpPort, normalizeSmtpHost, SmtpSecurityError } from "./smtpSecurity.js";

const identityFields = ["smtpHost", "smtpPort", "smtpSecure", "smtpUsername"];
const settingsFields = [...identityFields, "smtpEnabled", "smtpFromName", "smtpFromEmail"];

export { REENTER_SMTP_PASSWORD };

function reject(message) {
    throw new SmtpSecurityError("SMTP_SETTINGS_INVALID", message);
}

export function validateSmtpConnection(shop) {
    if (!isAllowedSmtpPort(shop.smtpPort)) {
        throw new SmtpSecurityError("SMTP_PORT_REJECTED", "SMTP verification is limited to ports 465 and 587.");
    }
    if (typeof shop.smtpSecure !== "boolean" || (Number(shop.smtpPort) === 465 && !shop.smtpSecure)) {
        reject("Use SSL/TLS on port 465 or STARTTLS on port 587. Save and test the connection.");
    }
    if (!shop.smtpHost) reject("SMTP host is required.");
    if (!shop.smtpUsername) reject("SMTP username is required.");
    return normalizeSmtpHost(shop.smtpHost);
}

function identity(shop) {
    if (!shop.id) reject("Missing SMTP shop identity.");
    return JSON.stringify([
        "smtp-v2", shop.id, validateSmtpConnection(shop), Number(shop.smtpPort),
        shop.smtpSecure, shop.smtpUsername,
    ]);
}

export function needsSmtpPassword(shop) {
    return !isBoundSecret(shop.smtpPasswordEncrypted) || shop.smtpLastError === REENTER_SMTP_PASSWORD;
}

export function readSmtpPassword(shop) {
    try {
        return decryptSecret(shop.smtpPasswordEncrypted, identity(shop));
    } catch {
        // Neither a legacy secret nor a failed authentication tag can be
        // upgraded using the current (potentially edited) connection fields.
        throw new SmtpSecurityError("SMTP_PASSWORD_REQUIRED", REENTER_SMTP_PASSWORD);
    }
}

export function smtpSnapshot(shop) {
    return {
        id: shop.id, authVersion: shop.authVersion, uninstalledAt: null,
        ...Object.fromEntries(settingsFields.map(key => [key, shop[key]])),
        smtpPasswordEncrypted: shop.smtpPasswordEncrypted,
        smtpVerifiedAt: shop.smtpVerifiedAt,
    };
}

function setting(key, value) {
    if (key === "smtpEnabled" || key === "smtpSecure") {
        if (typeof value !== "boolean") reject("Invalid SMTP security or enablement setting.");
        return value;
    }
    if (key === "smtpPort") {
        if (value == null || value === "") return null;
        if ((typeof value !== "string" && typeof value !== "number") ||
            !/^\d{1,5}$/.test(String(value))) {
            reject("SMTP verification is limited to ports 465 and 587.");
        }
        return Number(value);
    }
    if (value != null && typeof value !== "string") reject("Invalid SMTP setting.");
    return value?.trim() || null;
}

// Shared by both settings endpoints. Preserve omitted fields even while
// disabled. An editor must supply a new password for a different identity.
export function smtpSettingsPatch(shop, body) {
    const patch = {};
    for (const key of settingsFields) {
        if (!Object.hasOwn(body, key)) continue;
        const value = setting(key, body[key]);
        if (value === (shop[key] ?? null)) continue;
        if (key === "smtpHost" && value && shop.smtpHost &&
            value.toLowerCase().replace(/\.$/, "") === shop.smtpHost.toLowerCase().replace(/\.$/, "")) {
            continue;
        }
        patch[key] = value;
    }
    const password = body.smtpPassword ?? "";
    if (typeof password !== "string") reject("SMTP password is required.");
    if (!password && !Object.keys(patch).length) return {};

    const next = { ...shop, ...patch };
    const changedIdentity = identityFields.some(key => Object.hasOwn(patch, key));
    if (changedIdentity && shop.smtpPasswordEncrypted && !password) reject(REENTER_SMTP_PASSWORD);

    if (password || changedIdentity || patch.smtpEnabled || Object.hasOwn(patch, "smtpFromEmail")) {
        if (next.smtpEnabled || password) validateSmtpConnection(next);
        if (next.smtpEnabled && !next.smtpFromEmail) reject("From email is required.");
        if (next.smtpEnabled && !password && needsSmtpPassword(shop)) {
            reject(shop.smtpPasswordEncrypted ? REENTER_SMTP_PASSWORD : "SMTP password is required.");
        }
    }
    if (password) {
        // A password-only update from an old screen must not bind to a host
        // saved in another tab. The form confirms all four fields together.
        if (!identityFields.every(key => Object.hasOwn(body, key))) {
            reject(REENTER_SMTP_PASSWORD);
        }
        patch.smtpPasswordEncrypted = encryptSecret(password, identity(next));
    }

    return { ...patch, smtpVerifiedAt: null, smtpLastError: null };
}
