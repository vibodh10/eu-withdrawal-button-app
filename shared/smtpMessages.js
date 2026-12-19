// Only fixed, actionable messages can be returned to a browser or persisted
// as diagnostics. This also covers legacy status values on existing shops.
export const SMTP_DELIVERY_ERROR =
    "Secure SMTP delivery failed. Check the host, TLS certificate and credentials, then test the connection again.";
export const REENTER_SMTP_PASSWORD =
    "Check your SMTP host, port, security and username. Re-enter the password, save and test the connection.";

const messages = new Set([
    SMTP_DELIVERY_ERROR,
    REENTER_SMTP_PASSWORD,
    "SMTP verification is limited to ports 465 and 587.",
    "Use SSL/TLS on port 465 or STARTTLS on port 587. Save and test the connection.",
    "SMTP host is required.",
    "SMTP username is required.",
    "From email is required.",
    "SMTP password is required.",
    "Missing SMTP shop identity.",
    "Invalid SMTP security or enablement setting.",
    "Invalid SMTP setting.",
    "SMTP host is invalid.",
    "SMTP host must resolve only to public IP addresses.",
    "Too many SMTP verification attempts for this shop.",
    "SMTP verification is temporarily busy.",
    "SMTP verification is already in progress.",
    "SMTP verification timed out.",
    "Save and test the SMTP connection first.",
    "Check the SMTP server, TLS certificate, security mode and credentials. Save and test again.",
]);

export function smtpMessage(value, fallback = SMTP_DELIVERY_ERROR) {
    return messages.has(value) ? value : fallback;
}
