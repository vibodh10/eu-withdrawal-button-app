// Read-only rollout preflight. Never infer a second working channel from
// an address or a link. Affected shops require individual verification.
import "../src/lib/processDiagnostics.js";
import "dotenv/config";
import { prisma } from "../src/lib/db.js";
import { dpaCutoff, dpaState } from "../src/lib/dpa.js";
import { log } from "../src/lib/diagnostics.js";

try {
    const shops = await prisma.shop.findMany({
        where: { uninstalledAt: null },
        select: { dpaAcceptedAt: true },
    });
    const now = Date.now();
    const affected = shops.filter(shop =>
        !dpaState(shop, now).current ||
        (dpaCutoff !== null && shop.dpaAcceptedAt.getTime() < dpaCutoff)
    ).length;
    log.dpaAvailability(shops.length, affected);
    if (affected) process.exitCode = 2;
} finally {
    await prisma.$disconnect();
}
