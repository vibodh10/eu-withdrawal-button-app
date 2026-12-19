-- Additive only. A receipt and its webhook effects commit together.
-- No foreign key to Shop, so erasure cannot re-enable an old delivery.
CREATE TABLE "WebhookReceipt" (
    "key" TEXT NOT NULL,
    "deliveryKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebhookReceipt_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "WebhookReceipt_deliveryKey_key" ON "WebhookReceipt"("deliveryKey");
