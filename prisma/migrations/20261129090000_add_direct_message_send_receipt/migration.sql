-- Scoped direct-message receipts. Existing messages and memberships are not rewritten.
-- Keep messageId as a scalar: deleting a message must not release its send identity.
BEGIN;

CREATE TABLE "DirectMessageSendReceipt" (
    "id" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "sendKey" VARCHAR(36) NOT NULL,
    "fingerprint" VARCHAR(67) NOT NULL,
    "messageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retainUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DirectMessageSendReceipt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DirectMessageSendReceipt_senderId_fkey"
        FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DirectMessageSendReceipt_conversationId_fkey"
        FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "DirectMessageSendReceipt_scope_key"
    ON "DirectMessageSendReceipt"("senderId", "conversationId", "sendKey");
CREATE INDEX "DirectMessageSendReceipt_conversationId_idx"
    ON "DirectMessageSendReceipt"("conversationId");
CREATE INDEX "DirectMessageSendReceipt_retainUntil_id_idx"
    ON "DirectMessageSendReceipt"("retainUntil", "id");

COMMIT;
