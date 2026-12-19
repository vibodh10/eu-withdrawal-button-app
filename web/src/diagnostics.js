import { smtpMessage } from "../../shared/smtpMessages.js";

// Console events never include settings, URLs, API responses or exceptions.
const failure = event => () => console.error({ event });
export const report = Object.freeze({
    boot: failure("admin.load.failed"),
    language: failure("language.update.failed"),
    dpa: failure("dpa.accept.failed"),
    setup: failure("setup.status.failed"),
    billing: failure("billing.sync.failed"),
    requests: failure("requests.list.failed"),
    update: failure("requests.update.failed"),
    export: failure("requests.export.failed"),
    customer: failure("customer.delete.failed"),
    delete: failure("requests.delete.failed"),
});

// Show known validation and recovery instructions, never arbitrary gateway
// responses, fetch exceptions, SDK messages or nested provider objects.
const publicMessages = new Set([
    "Failed to sync billing state",
    "Could not create withdrawal page",
    "Shopify could not create the withdrawal page. Check the page settings and try again.",
    "Settings changed. Reload and check your SMTP settings before saving.",
    "Custom SMTP is available on the Pro plan.",
    "Enable custom SMTP and save the settings first.",
    "SMTP settings changed during verification. Test the current settings again.",
    "SMTP settings changed. Test the current settings again.",
    "Could not save SMTP verification status.",
    "Verified sending domains are available on the Pro plan.",
    "A sending domain is already connected. Remove it before adding another.",
    "Enter a domain or subdomain.",
    "Add a sending domain first.",
    "Verify the sending domain before configuring the sender.",
    "Enter a sender email address.",
    "The sender email must use the verified domain.",
    "Store access unavailable.",
    "Shopify installation state changed",
    "Shopify token refresh is in progress",
    "Could not establish Shopify access",
]);

export function publicMessage(value) {
    return publicMessages.has(value) ? value : smtpMessage(value, "");
}
