import { log } from "../lib/diagnostics.js";
import express from "express";
import { prisma } from "../lib/db.js";
import verifyRequest from "../middleware/verifyRequest.js";
import {
  buildManagedPricingUrl,
  syncManagedPricingForShop
} from "../lib/shopify.js";
import { publicEntitlementView } from "../lib/entitlements.js";

export const billingRouter = express.Router();

function publicBillingShopView(shop) {
    return {
        shopDomain: shop.shopDomain,
        plan: shop.plan,
        currentPlanHandle:
            shop.currentPlanHandle || null,
        currentSubscriptionStatus:
            shop.currentSubscriptionStatus || null,
        entitlement: publicEntitlementView(shop),
    };
}

// 🔒 Protect ALL billing routes
billingRouter.use(verifyRequest);

// 📊 Status
billingRouter.get("/status", (req, res) => {
  const shop = req.shop; // ✅ already loaded

  res.json({
    plan: shop.plan,
    isPro: publicEntitlementView(shop).isPaid,
    entitlement: publicEntitlementView(shop),
    currentPlanHandle: shop.currentPlanHandle,
    currentSubscriptionStatus: shop.currentSubscriptionStatus,
    pricingUrl: buildManagedPricingUrl(shop.shopDomain)
  });
});

// 💳 Open Shopify pricing page
billingRouter.post("/manage", (req, res) => {
  const shop = req.shop;

  res.json({
    ok: true,
    managedPricing: true,
    confirmationUrl: buildManagedPricingUrl(shop.shopDomain)
  });
});

// 🔄 Sync billing state from Shopify
billingRouter.post("/sync", async (req, res) => {
  const shop = req.shop;

  try {
    const result = await syncManagedPricingForShop(prisma, shop, {
      recoverRejectedToken: req.recoverRejectedShopToken,
    });

    res.json({
      ok: true,
      managedPricing: true,
      shop: publicBillingShopView(result.shop),
      subscription: result.subscription,
      source: result.source
    });
  } catch (error) {
    log.billingFailed(error);
    res.status(500).json({ error: "Failed to sync billing state" });
  }
});
