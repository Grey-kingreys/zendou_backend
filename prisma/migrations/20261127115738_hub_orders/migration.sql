-- CreateEnum
CREATE TYPE "HubOrderStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "HubPaymentMethod" AS ENUM ('OM', 'MOMO', 'KULU', 'PAYCARD', 'SOUTRA_MONEY', 'CARD');

-- CreateTable
CREATE TABLE "HubOrder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "packId" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "amountGnf" INTEGER NOT NULL,
    "method" "HubPaymentMethod" NOT NULL,
    "hubPaymentId" TEXT,
    "status" "HubOrderStatus" NOT NULL DEFAULT 'PENDING',
    "hubStatus" TEXT,
    "redirectUrl" TEXT,
    "otpRequired" BOOLEAN NOT NULL DEFAULT false,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "failureReason" TEXT,
    "retryAfter" TIMESTAMP(3),
    "refundShortfall" INTEGER,
    "lastHubReadAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HubOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HubNotificationEvent" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "hubPaymentId" TEXT,
    "orderId" TEXT,
    "occurredAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload" JSONB NOT NULL,

    CONSTRAINT "HubNotificationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HubOrder_hubPaymentId_key" ON "HubOrder"("hubPaymentId");

-- CreateIndex
CREATE INDEX "HubOrder_userId_createdAt_idx" ON "HubOrder"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "HubNotificationEvent_eventId_key" ON "HubNotificationEvent"("eventId");

-- CreateIndex
CREATE INDEX "HubNotificationEvent_orderId_idx" ON "HubNotificationEvent"("orderId");

-- AddForeignKey
ALTER TABLE "HubOrder" ADD CONSTRAINT "HubOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
