import "../src/lib/processDiagnostics.js";
import { log } from "../src/lib/diagnostics.js";
import "dotenv/config";

import { validatePricingConfiguration } from "../src/lib/shopify.js";
import { paidEntitlementMaxAgeMs } from "../src/lib/entitlements.js";
import { pricingReconciliationSettings } from "../src/lib/pricingReconciliation.js";

const pricing = validatePricingConfiguration();
const reconciliation = pricingReconciliationSettings();
const paidMaxAgeMs = paidEntitlementMaxAgeMs();

if (paidMaxAgeMs <= reconciliation.staleAfterMs) {
    throw new Error(
        "Paid entitlement maximum age must exceed the scheduled reconciliation interval"
    );
}

log.pricingConfig(
    pricing.paidHandles.size, paidMaxAgeMs,
    reconciliation.staleAfterMs, reconciliation.partnerRequestIntervalMs
);
