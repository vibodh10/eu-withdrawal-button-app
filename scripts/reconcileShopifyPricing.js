import "../src/lib/processDiagnostics.js";
import { log } from "../src/lib/diagnostics.js";
import "dotenv/config";

import { prisma } from "../src/lib/db.js";
import {
    syncManagedPricingForShop,
    validatePricingConfiguration,
} from "../src/lib/shopify.js";
import { getEntitlementKind } from "../src/lib/entitlements.js";
import {
    createRateLimitedPartnerQuery,
    pricingReconciliationSettings,
} from "../src/lib/pricingReconciliation.js";

const pricingConfiguration = validatePricingConfiguration();
const reconciliationSettings = pricingReconciliationSettings();
const partnerQuery = createRateLimitedPartnerQuery(undefined, {
    minimumIntervalMs: reconciliationSettings.partnerRequestIntervalMs,
});

log.pricingConfig(pricingConfiguration.paidHandles.size);

let checked = 0;
let failed = 0;
try {
    const candidateShops = await prisma.shop.findMany({
        where: {
            grandfatheredFreeAt: { not: null },
            grandfatheredFreeRevokedAt: null,
            uninstalledAt: null,
        },
        orderBy: { shopDomain: "asc" },
    });

    for (const shop of candidateShops) {
        checked += 1;
        try {
            const result = await syncManagedPricingForShop(prisma, shop, {
                partnerQuery,
            });
            log.pricingResult(checked, getEntitlementKind(result.shop), result.historicalPaidActivation);
        } catch (error) {
            failed += 1;
            log.reconcileFailed(error);
        }
    }
    log.pricingSummary(checked, failed);
    if (failed) process.exitCode = 1;
} catch (error) {
    log.pricingCronFailed(error);
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
