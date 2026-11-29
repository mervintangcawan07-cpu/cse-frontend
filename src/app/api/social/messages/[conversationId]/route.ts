// Relative Path: src/app/api/social/messages/[conversationId]/route.ts
import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { getAuthenticatedUser } from "@/lib/serverAuth";
import { prisma } from "@/lib/prisma";
import { createNotification } from "@/lib/notifications";
import {
  MESSAGING_LIMITER,
  checkRateLimit,
  createRateLimitResponse,
} from "@/lib/ratelimit";

function isReplyTargetForeignKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as {
    code?: unknown;
    meta?: {
      field_name?: unknown;
      driverAdapterError?: {
        cause?: {
          kind?: unknown;
          constraint?: { index?: unknown; fields?: unknown };
        };
      };
    };
  };
  if (failure.code !== "P2003") return false;
  const field = failure.meta?.field_name;
  if (field === "replyToId" || field === "DirectMessage_replyToId_fkey" ||
      field === "DirectMessage_replyToId_fkey (index)") return true;

  const cause = failure.meta?.driverAdapterError?.cause;
  const constraint = cause?.constraint;
  return cause?.kind === "ForeignKeyConstraintViolation" &&
    (constraint?.index === "DirectMessage_replyToId_fkey" ||
      (Array.isArray(constraint?.fields) && constraint.fields.length === 1 &&
        constraint.fields[0] === "replyToId"));
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  try {
    const resolvedParams = await params;
    const conversationId = String(resolvedParams.conversationId);

    const authenticatedUser = await getAuthenticatedUser();
    if (!authenticatedUser) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const userId = authenticatedUser.id;

    // Verify user is a participant
    const participant = await prisma.directMessageParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId,
        },
      },
    });

    if (!participant) {
      return NextResponse.json({ error: "Access denied to conversation" }, { status: 403 });
    }

    // Mark messages sent by other user as READ
    await prisma.directMessage.updateMany({
      where: {
        conversationId,
        senderId: { not: userId },
        state: { not: "READ" },
      },
      data: { state: "READ" },
    });

    const messages = await prisma.directMessage.findMany({
      where: { conversationId },
      include: {
        sender: {
          select: {
            id: true,
            name: true,
            email: true,
            studyProfile: { select: { displayName: true, avatar: true } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 100,
    });

    const replyIds = [...new Set(messages.flatMap((m) => m.replyToId ? [m.replyToId] : []))];
    const replyTargets = replyIds.length
      ? await prisma.directMessage.findMany({
          where: { conversationId, id: { in: replyIds } },
          select: { id: true, content: true, senderId: true },
        })
      : [];
    const repliesById = new Map(replyTargets.map((target) => [target.id, {
      id: target.id,
      content: target.content,
      senderId: target.senderId,
    }]));

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        participants: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                isPaid: true,
                lastActiveAt: true,
                studyProfile: { select: { displayName: true, avatar: true } },
              },
            },
          },
        },
      },
    });

    const otherParticipant = conversation?.participants.find((p) => p.userId !== userId)?.user || null;

    return NextResponse.json({
      success: true,
      otherUser: otherParticipant,
      messages: messages.map((m) => ({
        id: m.id,
        content: m.content,
        senderId: m.senderId,
        senderName: m.sender.studyProfile?.displayName || m.sender.name,
        state: m.state,
        createdAt: m.createdAt,
        replyTo: m.replyToId ? repliesById.get(m.replyToId) ?? null : null,
      })),
    });
  } catch {
    console.error("[MESSAGES_GET_ERROR]");
    return NextResponse.json({ error: "Failed to fetch messages" }, { status: 500 });
  }
}

type SendCode = keyof typeof sendErrors;
const sendErrors = {
  SEND_UNAUTHORIZED: [401, "Unauthorized"],
  SEND_ACCESS_DENIED: [403, "Access denied to conversation"],
  SEND_INVALID_REQUEST: [400, "Invalid message request"],
  SEND_REPLY_UNAVAILABLE: [400, "Reply target unavailable"],
  SEND_ACCOUNT_CHANGED: [409, "The signed-in account changed. Review the conversation before sending."],
  SEND_KEY_CONFLICT: [409, "This send identity belongs to a different message."],
  SEND_MESSAGE_UNAVAILABLE: [410, "The accepted message is no longer available."],
  SEND_NOT_COMMITTED: [503, "This attempt did not send a message. Please try again."],
  SEND_OUTCOME_UNKNOWN: [503, "Could not confirm the send. Retry using the same send identity."],
} as const;

const SEND_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SEND_TRANSACTION = { isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 5_000 } as const;
const receiptScopeIndex = "DirectMessageSendReceipt_scope_key";
const receiptScopeColumns = ["senderId", "conversationId", "sendKey"];
const senderDetails = {
  sender: { select: { name: true, studyProfile: { select: { displayName: true } } } },
} as const;

type Quote = { id: string; content: string; senderId: string };
type MessageRow = Prisma.DirectMessageGetPayload<{ include: typeof senderDetails }>;
type SendOutcome = { response: Response; created?: MessageRow };
const receiptCollision = Symbol("scoped send receipt collision");
const replyForeignKey = Symbol("reply foreign key rejection");
const replyUnavailable = Symbol("reply target unavailable");

function sendError(code: SendCode, error: string = sendErrors[code][1]) {
  return NextResponse.json({ error, code }, { status: sendErrors[code][0] });
}

function sendAcknowledgment(message: MessageRow, replyTo: Quote | null) {
  return NextResponse.json({
    success: true,
    message: {
      id: message.id,
      content: message.content,
      senderId: message.senderId,
      senderName: message.sender.studyProfile?.displayName || message.sender.name,
      state: message.state,
      createdAt: message.createdAt,
      replyTo: replyTo ? { id: replyTo.id, content: replyTo.content, senderId: replyTo.senderId } : null,
    },
  });
}

function isReceiptScopeCollision(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const failure = error as {
    code?: unknown;
    meta?: {
      target?: unknown;
      modelName?: unknown;
      driverAdapterError?: { cause?: { kind?: unknown; constraint?: { index?: unknown; fields?: unknown } } };
    };
  };
  if (failure.code !== "P2002") return false;
  const meta = failure.meta;
  if (meta?.modelName !== undefined && meta.modelName !== "DirectMessageSendReceipt") return false;

  const isScope = (target: unknown) => target === receiptScopeIndex ||
    (Array.isArray(target) && target.length === receiptScopeColumns.length &&
      receiptScopeColumns.every((column, index) => target[index] === column));
  if (meta?.target !== undefined) return isScope(meta.target);
  const cause = meta?.driverAdapterError?.cause;
  return cause?.kind === "UniqueConstraintViolation" &&
    (cause.constraint?.index !== undefined
      ? cause.constraint.index === receiptScopeIndex
      : isScope(cause.constraint?.fields));
}

async function lockSendMembership(tx: Prisma.TransactionClient, conversationId: string, senderId: string) {
  // Parent first, then membership. The successful membership lock is the send/replay
  // authorization point. A winning row deletion is visible at ReadCommitted.
  const [conversation] = await tx.$queryRaw<{ id: string; updatedAt: Date }[]>`
    SELECT "id", "updatedAt" FROM "Conversation"
    WHERE "id" = ${conversationId} FOR NO KEY UPDATE
  `;
  if (!conversation) return null;
  const [member] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "DirectMessageParticipant"
    WHERE "conversationId" = ${conversationId} AND "userId" = ${senderId} FOR SHARE
  `;
  return member ? conversation : null;
}

async function notifyFirstCommit(conversationId: string, message: MessageRow) {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { participants: true },
    });
    const recipient = conversation?.participants.find((p) => p.userId !== message.senderId);
    if (!recipient) return;

    const senderName = message.sender.studyProfile?.displayName || message.sender.name || "A classmate";
    const preview = message.content.length > 65 ? `${message.content.slice(0, 62)}...` : message.content;
    await createNotification({
      userId: recipient.userId,
      type: "DIRECT_MESSAGE",
      title: `New Message from ${senderName}`,
      message: `"${preview}"`,
    });
  } catch {
    console.error("[MESSAGES_POST_NOTICE_UNAVAILABLE]");
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  let committedAcknowledgment: Response | undefined;
  try {
    const { conversationId } = await params;
    const authenticatedUser = await getAuthenticatedUser();
    if (!authenticatedUser) return sendError("SEND_UNAUTHORIZED");
    const senderId = authenticatedUser.id;

    // Preserve the existing membership/limiter order. The transaction checks membership
    // again before inspecting any receipt or accepting a send.
    const participant = await prisma.directMessageParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId: senderId } },
      select: { id: true },
    });
    if (!participant) return sendError("SEND_ACCESS_DENIED");

    const rateResult = await checkRateLimit(MESSAGING_LIMITER, `msg:${senderId}`);
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult, "You are sending messages too quickly. Please wait a moment.");
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return sendError("SEND_INVALID_REQUEST");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return sendError("SEND_INVALID_REQUEST");
    const { content, replyToId, sendKey: suppliedKey, expectedSenderId } = body as Record<string, unknown>;

    // Browser correlation only. Cookie-backed auth remains the only sender authority.
    if (expectedSenderId !== undefined && expectedSenderId !== senderId) return sendError("SEND_ACCOUNT_CHANGED");
    if (typeof content !== "string" || !content.trim()) {
      return sendError("SEND_INVALID_REQUEST", "Message content cannot be empty");
    }
    const trimmedContent = content.trim();
    if (trimmedContent.length > 2000) {
      return sendError("SEND_INVALID_REQUEST", "Message content must not exceed 2000 characters");
    }
    if (trimmedContent.includes("\0")) return sendError("SEND_INVALID_REQUEST");

    let targetId: string | null = null;
    if (replyToId !== undefined && replyToId !== null) {
      if (typeof replyToId !== "string" || replyToId.trim().length > 100 || replyToId.includes("\0")) {
        return sendError("SEND_REPLY_UNAVAILABLE");
      }
      targetId = replyToId.trim() || null;
    }

    let scope: { senderId: string; conversationId: string; sendKey: string } | null = null;
    let fingerprint = "";
    if (suppliedKey !== undefined) {
      if (typeof suppliedKey !== "string" || suppliedKey.length !== 36 || !SEND_KEY.test(suppliedKey)) {
        return sendError("SEND_INVALID_REQUEST", "Invalid send identity");
      }
      const sendKey = suppliedKey.toLowerCase();
      scope = { senderId, conversationId, sendKey };
      const intent = JSON.stringify([1, senderId, conversationId, sendKey, trimmedContent, targetId]);
      fingerprint = `v1:${createHash("sha256").update(intent, "utf8").digest("hex")}`;
    }

    let commitMayHaveStarted = false;
    let receiptOutcomeUnresolved = scope !== null;
    let replayFallback: Response | undefined;

    const runSend = (allowCreate: boolean) => prisma.$transaction(async (tx): Promise<SendOutcome> => {
      const conversation = await lockSendMembership(tx, conversationId, senderId);
      if (!conversation) return { response: sendError("SEND_ACCESS_DENIED") };

      if (scope) {
        const receipt = await tx.directMessageSendReceipt.findUnique({
          where: { senderId_conversationId_sendKey: scope },
          select: { fingerprint: true, messageId: true },
        });
        if (receipt) {
          if (!receipt.messageId || !/^v1:[0-9a-f]{64}$/.test(receipt.fingerprint)) {
            return { response: sendError("SEND_OUTCOME_UNKNOWN") };
          }
          if (receipt.fingerprint !== fingerprint) return { response: sendError("SEND_KEY_CONFLICT") };

          // Resolve the original accepted root before any new-send reply validation.
          // A missing root is a tombstone, independent of receipt retention eligibility.
          const original = await tx.directMessage.findFirst({
            where: { id: receipt.messageId, conversationId, senderId },
            include: senderDetails,
          });
          if (!original) return { response: sendError("SEND_MESSAGE_UNAVAILABLE") };
          const withoutQuote = sendAcknowledgment(original, null);
          if (!original.replyToId) return { response: withoutQuote };

          try {
            const quote = await tx.directMessage.findFirst({
              where: { id: original.replyToId, conversationId },
              select: { id: true, content: true, senderId: true },
            });
            return { response: sendAcknowledgment(original, quote) };
          } catch (error) {
            // This is a read-only replay of an already committed root. Let Prisma
            // roll back the potentially aborted transaction, then return its safe DTO.
            replayFallback = withoutQuote;
            throw error;
          }
        }
      }
      if (!allowCreate) return { response: sendError("SEND_OUTCOME_UNKNOWN") };
      receiptOutcomeUnresolved = false;

      let receiptId: string | undefined;
      if (scope) {
        const createdAt = new Date();
        try {
          const receipt = await tx.directMessageSendReceipt.create({
            data: {
              ...scope, fingerprint, createdAt,
              retainUntil: new Date(createdAt.getTime() + RECEIPT_RETENTION_MS),
            },
            select: { id: true },
          });
          receiptId = receipt.id;
        } catch (error) {
          if (isReceiptScopeCollision(error)) throw receiptCollision;
          throw error;
        }
      }

      let quote: Quote | null = null;
      if (targetId) {
        // Serialize target deletion with the new send. Capture only the scoped
        // projection here so no fallible quote query is needed after commit.
        const [target] = await tx.$queryRaw<Quote[]>`
          SELECT "id", "content", "senderId" FROM "DirectMessage"
          WHERE "id" = ${targetId} AND "conversationId" = ${conversationId} FOR SHARE
        `;
        if (!target) throw replyUnavailable;
        quote = target;
      }

      let message: MessageRow;
      try {
        message = await tx.directMessage.create({
          data: { conversationId, senderId, content: trimmedContent, state: "SENT", replyToId: targetId },
          include: senderDetails,
        });
      } catch (error) {
        if (targetId && isReplyTargetForeignKeyError(error)) throw replyForeignKey;
        throw error;
      }

      await tx.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date(Math.max(conversation.updatedAt.getTime(), message.createdAt.getTime())) },
      });
      if (receiptId) {
        await tx.directMessageSendReceipt.update({ where: { id: receiptId }, data: { messageId: message.id } });
      }
      const response = sendAcknowledgment(message, quote);
      // Prisma owns COMMIT after the callback returns. A rejection beyond this point
      // cannot reliably distinguish rollback from lost database acknowledgement.
      commitMayHaveStarted = true;
      return { response, created: message };
    }, SEND_TRANSACTION);

    let result: SendOutcome;
    try {
      result = await runSend(true);
    } catch (error) {
      if (replayFallback) return replayFallback;
      if (error === receiptCollision) {
        // A transaction with a uniqueness error cannot be reused.
        try {
          return (await runSend(false)).response;
        } catch {
          return replayFallback ?? sendError("SEND_OUTCOME_UNKNOWN");
        }
      }
      if (error === replyUnavailable) return sendError("SEND_REPLY_UNAVAILABLE");
      if (error === replyForeignKey && targetId) {
        const rejectedTargetId = targetId;
        try {
          // Preserve Phase 6's narrow translation only after scoped confirmation,
          // using a fresh transaction because the write statement may have aborted.
          const missing = await prisma.$transaction(async (tx) => {
            if (!await lockSendMembership(tx, conversationId, senderId)) return null;
            const target = await tx.directMessage.findFirst({
              where: { id: rejectedTargetId, conversationId }, select: { id: true },
            });
            return !target;
          }, SEND_TRANSACTION);
          if (missing === null) return sendError("SEND_ACCESS_DENIED");
          if (missing) return sendError("SEND_REPLY_UNAVAILABLE");
        } catch {
          // The original write callback failed before COMMIT.
        }
      }
      const outcomeUnknown = commitMayHaveStarted || receiptOutcomeUnresolved;
      console.error(outcomeUnknown ? "[MESSAGES_POST_OUTCOME_UNKNOWN]" : "[MESSAGES_POST_NOT_COMMITTED]");
      return sendError(outcomeUnknown ? "SEND_OUTCOME_UNKNOWN" : "SEND_NOT_COMMITTED");
    }

    if (result.created) {
      committedAcknowledgment = result.response;
      await notifyFirstCommit(conversationId, result.created);
    }
    return result.response;
  } catch {
    if (committedAcknowledgment) return committedAcknowledgment;
    // Setup and request-level failures happen before the write transaction.
    console.error("[MESSAGES_POST_SETUP_UNAVAILABLE]");
    return sendError("SEND_NOT_COMMITTED");
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  try {
    const resolvedParams = await params;
    const conversationId = String(resolvedParams.conversationId);

    const authenticatedUser = await getAuthenticatedUser();
    if (!authenticatedUser) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const userId = authenticatedUser.id;

    const { searchParams } = new URL(request.url);
    const messageId = searchParams.get("messageId");

    // 1. Single message deletion if messageId is provided
    if (messageId) {
      const msg = await prisma.directMessage.findUnique({
        where: { id: String(messageId) },
      });

      if (!msg || msg.conversationId !== conversationId) {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }

      if (msg.senderId !== userId && authenticatedUser.role !== "ADMIN") {
        return NextResponse.json({ error: "You can only delete your own messages" }, { status: 403 });
      }

      await prisma.directMessage.delete({
        where: { id: String(messageId) },
      });

      return NextResponse.json({ success: true, message: "Message deleted" });
    }

    // 2. Full conversation deletion (Authorized for either classmate participant or ADMIN)
    const isParticipant = await prisma.directMessageParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId,
        },
      },
    });

    if (!isParticipant && authenticatedUser.role !== "ADMIN") {
      return NextResponse.json({ error: "Access denied: You are not a participant in this conversation" }, { status: 403 });
    }

    // Cascade deletion of messages and participants is handled by DB schema relation
    await prisma.conversation.delete({
      where: { id: conversationId },
    });

    return NextResponse.json({ success: true, message: "Conversation deleted successfully" });
  } catch (error: any) {
    console.error("[MESSAGES_DELETE_ERROR]", error);
    return NextResponse.json({ error: "Failed to delete message or conversation" }, { status: 500 });
  }
}
