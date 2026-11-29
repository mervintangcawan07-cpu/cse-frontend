// Relative Path: src/lib/payment/paymentFinalizationService.ts
import { prisma } from "@/lib/prisma";
import { LedgerService } from "@/lib/accounting/ledgerService";
import { PartnerService } from "@/lib/accounting/partnerService";
import { ReferralService } from "@/lib/referral/referralService";
import { TaxService } from "@/lib/accounting/taxService";
import { randomUUID } from "node:crypto";
import type { Prisma, FinancialLedgerEntry } from "@prisma/client";

export interface FinalizePaymentParams {
  userId: string;
  checkoutSessionId: string;
  planType: string;
  purchaseAmountCentavos: number;
  feeAmountCentavos?: number;
  partnerCode?: string | null;
  campaignSource?: string;
  paymentIntentId?: string;
  receiptUrl?: string;
  source: "WEBHOOK" | "VERIFY_POLL";
  expectedAmountCentavos?: number;
  expectedCurrency?: string;
  providerCurrency?: string;
}

export interface FinalizePaymentResult {
  success: boolean;
  alreadyFinalized: boolean;
  transactionId: string;
  paidUntil: Date | null;
}

const ATOMIC_RECEIPT_ACTION = "PAYMENT_ATOMIC_FINALIZATION_COMMITTED_V1";
const MAX_CENTAVOS = 2_147_483_647;
class CheckoutIdentityChanged extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (record(value)) return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Invalid financial receipt value.");
  return encoded;
}

function financialFields(value: object, fields: readonly string[]): Record<string, unknown> {
  const source = value as Record<string, unknown>;
  return Object.fromEntries(fields.map(key => [key, source[key] instanceof Date ? source[key].toISOString() : source[key] ?? null]));
}

async function lock(tx: Prisma.TransactionClient, identity: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))::text AS lock_result`;
}

function requirePair(
  rows: readonly FinancialLedgerEntry[], type: FinancialLedgerEntry["transactionType"],
  sourceEntity: string, sourceId: string, amount: number, debit: string, credit: string
): void {
  const pair = rows.filter(row => row.transactionType === type && row.sourceEntity === sourceEntity && row.sourceId === sourceId);
  if (pair.length !== 2 || pair.filter(row => row.entryType === "DEBIT" && row.accountCategory === debit).length !== 1 ||
      pair.filter(row => row.entryType === "CREDIT" && row.accountCategory === credit).length !== 1 ||
      pair.some(row => row.amountCentavos !== amount || row.currency !== "PHP")) {
    throw new Error("PAYMENT_FINANCIAL_PAIR_REQUIRES_REVIEW");
  }
}

async function financialSnapshot(tx: Prisma.TransactionClient, transactionId: string) {
  const ledger = await tx.financialLedgerEntry.findMany({where: {transactionId}, orderBy: {id: "asc"}});
  const reward = await tx.referralReward.findUnique({where: {transactionId}});
  const commission = await tx.partnerCommission.findUnique({where: {transactionId}});
  const taxes = await tx.taxRecord.findMany({where: {transactionId}, orderBy: {id: "asc"}});
  const rewardAudits = reward ? await tx.referralAuditLog.findMany({
    where: {targetType: "REWARD", targetId: reward.id, action: "REWARD_CREATED"}, orderBy: {id: "asc"}, select: {id: true},
  }) : [];
  const immutable = {
    ledger: ledger.filter(row => row.transactionType !== "PAYMONGO_FEE").map(row => financialFields(row,
      ["id", "transactionId", "transactionType", "accountCategory", "entryType", "amountCentavos", "currency", "sourceEntity", "sourceId", "effectiveDate"])),
    reward: reward ? financialFields(reward, ["id", "referralId", "inviterId", "referredUserId", "transactionId", "purchaseAmountCentavos", "rewardType", "effectiveRate", "rewardAmountCentavos", "currency", "holdingUntil"]) : null,
    rewardAuditIds: rewardAudits.map(row => row.id),
    commission: commission ? financialFields(commission, ["id", "partnerId", "transactionId", "purchaseAmountCentavos", "commissionModel", "effectiveRate", "commissionAmountCentavos", "currency", "campaignSource", "holdingUntil"]) : null,
    taxes: taxes.map(row => financialFields(row, ["id", "taxConfigId", "transactionId", "taxableAmountCentavos", "appliedRate", "taxAmountCentavos", "calculationBasis", "effectiveDate"])),
  };
  return {ledger, reward, commission, taxes, rewardAudits, immutable};
}

export class PaymentFinalizationService {
  /**
   * Commits a new verified payment and all required local financial effects in
   * one transaction. Provider delivery/unknown commit recovery remain external
   * release obligations. Historical PAID rows are never implicitly repaired.
   */
  static async finalizeVerifiedPayment(
    params: FinalizePaymentParams
  ): Promise<FinalizePaymentResult> {
    const {
      userId,
      checkoutSessionId,
      planType,
      purchaseAmountCentavos,
      feeAmountCentavos = 0,
      partnerCode,
      campaignSource = "direct",
      paymentIntentId,
      receiptUrl,
      source,
      expectedAmountCentavos,
      expectedCurrency,
      providerCurrency,
    } = params;

    if (!["1_MONTH", "6_MONTHS", "1_YEAR"].includes(planType)) {
      throw new Error("Unsupported pricing plan.");
    }

    // 🔒 1. CURRENCY VALIDATION
    const effectiveCurrency = (providerCurrency || "PHP").toUpperCase();
    if (effectiveCurrency !== "PHP") {
      throw new Error(`Unsupported currency: ${effectiveCurrency}. Only PHP is supported.`);
    }

    if (expectedCurrency && expectedCurrency.toUpperCase() !== "PHP") {
      throw new Error(`Invalid expected currency snapshot: ${expectedCurrency}.`);
    }

    if (!Number.isSafeInteger(purchaseAmountCentavos) || purchaseAmountCentavos <= 0 || purchaseAmountCentavos > MAX_CENTAVOS ||
        !Number.isSafeInteger(feeAmountCentavos) || feeAmountCentavos < 0 || feeAmountCentavos > MAX_CENTAVOS) {
      throw new Error("Invalid payment or fee amount in centavos.");
    }
    if (!userId || !checkoutSessionId) throw new Error("Missing verified payment identity.");
    const normalizedAmountCentavos = purchaseAmountCentavos;
    const amountPesos = Math.round(normalizedAmountCentavos / 100);

    // 1. ATOMIC TRANSACTION: Check if already finalized, update User and Transaction
    // 🔒 2. EXACT AMOUNT RECONCILIATION
    if (expectedAmountCentavos !== undefined) {
      if (!Number.isSafeInteger(expectedAmountCentavos) || expectedAmountCentavos <= 0 || expectedAmountCentavos > MAX_CENTAVOS) {
        throw new Error("Invalid expected amount snapshot.");
      }
      if (normalizedAmountCentavos !== expectedAmountCentavos) {
        throw new Error(
          `Amount reconciliation failed: expected ${expectedAmountCentavos} centavos, received ${normalizedAmountCentavos} centavos.`
        );
      }
    } else {
      // Legacy checkout session without snapshot metadata:
      // Perform strict server-side expected-price reconstruction
      console.warn(
        `[PaymentFinalizationService] LEGACY_CHECKOUT_WITHOUT_AMOUNT_SNAPSHOT: Checkout ${checkoutSessionId} lacks snapshot metadata. Reconstructing expected price.`
      );

      const pricingPlan = await prisma.pricingPlan.findUnique({
        where: { planType },
      });

      const defaultPrices: Record<string, number> = {
        "1_MONTH": 9900,
        "6_MONTHS": 19900,
        "1_YEAR": 29900,
      };

      const baseAmountCentavos = pricingPlan ? pricingPlan.price * 100 : defaultPrices[planType];
      if (!Number.isSafeInteger(baseAmountCentavos) || baseAmountCentavos <= 0 || baseAmountCentavos > MAX_CENTAVOS) {
        throw new Error("Required pricing configuration is invalid.");
      }

      let expectedCentavos = baseAmountCentavos;
      if (partnerCode) {
          const partner = await PartnerService.resolvePartnerByCodeOrSlug(partnerCode);
          if (partner?.discountPercent !== null && partner?.discountPercent !== undefined && !Number.isFinite(partner.discountPercent)) {
            throw new Error("Required partner discount configuration is invalid.");
          }
          if (partner && partner.discountPercent && partner.discountPercent > 0) {
            const discountMultiplier = (100 - partner.discountPercent) / 100;
            expectedCentavos = Math.max(100, Math.round(baseAmountCentavos * discountMultiplier));
          }
      }

      if (normalizedAmountCentavos !== expectedCentavos && normalizedAmountCentavos !== baseAmountCentavos) {
        throw new Error(
          `Legacy amount reconciliation failed: expected ${expectedCentavos} (or base ${baseAmountCentavos}) centavos, received ${normalizedAmountCentavos} centavos.`
        );
      }
    }

    // A hint is never authoritative. Resolve the root before checkout; retry a
    // concurrent winner only after the entire previous transaction has ended.
    for (let attempt = 0; attempt < 3; attempt++) {
      const hint = await prisma.transaction.findUnique({where: {checkoutSessionId}, select: {id: true}});
      const rootId = hint?.id ?? `txn_${randomUUID()}`;
      const notices: Array<() => Promise<void>> = [];
      try {
        const result = await prisma.$transaction(async tx => {
          await lock(tx, rootId);
          await lock(tx, checkoutSessionId);
          const existing = await tx.transaction.findUnique({where: {checkoutSessionId}});
          if ((existing && existing.id !== rootId) || (hint && !existing)) throw new CheckoutIdentityChanged();
          if (existing) {
            if (existing.userId !== userId) throw new Error("Checkout ownership mismatch.");
            if (existing.status !== "PAID") throw new Error("TERMINAL_STATE_CONFLICT: Payment is not PAID.");
            if (existing.planType !== planType || existing.grossAmountCentavos !== normalizedAmountCentavos ||
                (existing.paymentIntentId && paymentIntentId && existing.paymentIntentId !== paymentIntentId)) {
              throw new Error("Payment replay identity mismatch.");
            }
            const reversals = await tx.financialLedgerEntry.count({where: {
              transactionId: existing.id, transactionType: {in: ["REFUND_REVERSAL", "CHARGEBACK_REVERSAL"]},
            }});
            if (reversals > 0) throw new Error("TERMINAL_STATE_CONFLICT: Payment has refund or chargeback evidence.");

            // Only this writer's committed receipt can establish completeness.
            // Never infer historical applicability from today's settings.
            const receipts = await tx.accountingAuditLog.findMany({where: {
              action: ATOMIC_RECEIPT_ACTION, targetType: "TRANSACTION", targetId: existing.id,
            }, take: 2});
            const receipt = receipts.length === 1 ? receipts[0].metadata : null;
            if (!record(receipt) || receipt.version !== 1 || receipt.transactionId !== existing.id ||
                receipt.checkoutSessionId !== checkoutSessionId || receipt.userId !== userId ||
                receipt.planType !== planType || receipt.purchaseAmountCentavos !== normalizedAmountCentavos) {
              throw new Error("HISTORICAL_PAYMENT_REQUIRES_REVIEW");
            }
            const current = await financialSnapshot(tx, existing.id);
            if (stableJson(receipt.financial) !== stableJson(current.immutable)) {
              throw new Error("PAYMENT_FINANCIAL_RECEIPT_REQUIRES_REVIEW");
            }
            requirePair(current.ledger, "PAYMENT_RECEIVED", "Transaction", existing.id,
              normalizedAmountCentavos, "CASH_PAYMONGO", "REVENUE_PREMIUM");

            const recordedFee = existing.feeAmountCentavos ?? 0;
            const feeRows = current.ledger.filter(row => row.transactionType === "PAYMONGO_FEE");
            if (!Number.isSafeInteger(recordedFee) || recordedFee < 0 ||
                typeof receipt.feeAtCommit !== "number" || !Number.isSafeInteger(receipt.feeAtCommit) || receipt.feeAtCommit < 0 || receipt.feeAtCommit > MAX_CENTAVOS ||
                (receipt.feeAtCommit > 0 && receipt.feeAtCommit !== recordedFee)) {
              throw new Error("PAYMENT_FEE_REQUIRES_REVIEW");
            }
            if (recordedFee > 0) {
              if (feeRows.length !== 2) throw new Error("PAYMENT_FEE_REQUIRES_REVIEW");
              requirePair(current.ledger, "PAYMONGO_FEE", "Transaction", existing.id,
                recordedFee, "EXPENSE_PAYMENT_FEE", "CASH_PAYMONGO");
            } else {
              if (feeRows.length !== 0) throw new Error("PAYMENT_FEE_REQUIRES_REVIEW");
              if (feeAmountCentavos > 0) {
                await LedgerService.recordPaymentFee({transactionId: existing.id, feeAmountCentavos}, tx);
                await tx.transaction.update({where: {id: existing.id}, data: {feeAmountCentavos}});
                const enriched = await tx.financialLedgerEntry.findMany({where: {transactionId: existing.id}});
                requirePair(enriched, "PAYMONGO_FEE", "Transaction", existing.id,
                  feeAmountCentavos, "EXPENSE_PAYMENT_FEE", "CASH_PAYMONGO");
              }
            }
            // A nonzero recorded fee remains authoritative on later delivery.
            const user = await tx.user.findUnique({where: {id: userId}, select: {paidUntil: true}});
            return {success: true, alreadyFinalized: true, transactionId: existing.id, paidUntil: user?.paidUntil ?? null};
          }

          // Attribution writes are local to this attempt and roll back with it.
          await lock(tx, `payment-attribution:${userId}`);
          if (partnerCode) {
            await PartnerService.recordPartnerAttributionOnSignup({referredUserId: userId, codeOrSlug: partnerCode, campaignSource}, tx);
          }
          const partnerIdentity = await tx.partnerAttribution.findUnique({where: {referredUserId: userId}, select: {partnerId: true}});
          const referralIdentity = await tx.referral.findUnique({where: {referredUserId: userId}, select: {inviterId: true}});
          if (partnerIdentity) await lock(tx, `partner-finance:${partnerIdentity.partnerId}`);
          if (referralIdentity) await lock(tx, `referral-finance:${referralIdentity.inviterId}`);
          const freshPartner = await tx.partnerAttribution.findUnique({where: {referredUserId: userId}, select: {partnerId: true}});
          const freshReferral = await tx.referral.findUnique({where: {referredUserId: userId}, select: {inviterId: true}});
          if ((freshPartner?.partnerId ?? null) !== (partnerIdentity?.partnerId ?? null) ||
              (freshReferral?.inviterId ?? null) !== (referralIdentity?.inviterId ?? null)) {
            throw new Error("Payment attribution changed while acquiring financial locks.");
          }
          await lock(tx, `user-entitlement:${userId}`);
          const user = await tx.user.findUnique({where: {id: userId}, select: {id: true, isPaid: true, paidUntil: true}});
          if (!user) throw new Error("Payment user not found.");
          const now = new Date();
          const paidUntil = user.paidUntil && user.paidUntil > now ? new Date(user.paidUntil) : new Date(now);
          paidUntil.setDate(paidUntil.getDate() + (planType === "1_MONTH" ? 30 : planType === "6_MONTHS" ? 180 : 365));
          const transaction = await tx.transaction.create({data: {
            id: rootId, userId, checkoutSessionId, amount: amountPesos,
            grossAmountCentavos: normalizedAmountCentavos, discountAmountCentavos: 0,
            feeAmountCentavos, planType, status: "PAID",
            paymentIntentId: paymentIntentId ?? null, receiptUrl: receiptUrl ?? null,
          }});
          await tx.user.update({where: {id: userId}, data: {isPaid: true, planType, paidUntil}});
          await LedgerService.recordPaymentReceived({transactionId: transaction.id, amountCentavos: normalizedAmountCentavos, userId, planType}, tx);
          if (feeAmountCentavos > 0) await LedgerService.recordPaymentFee({transactionId: transaction.id, feeAmountCentavos}, tx);

          const context = {tx, strictFinancial: true as const,
            lockedPartnerId: partnerIdentity?.partnerId ?? null, lockedInviterId: referralIdentity?.inviterId ?? null,
            deferNotification: (notice: () => Promise<void>) => {notices.push(notice);}};
          await PartnerService.qualifyPartnerPayment({userId, transactionId: transaction.id,
            customerPaymentCentavos: normalizedAmountCentavos, grossAmountCentavos: normalizedAmountCentavos, campaignSource}, context);
          await ReferralService.qualifyReferralPayment({userId, transactionId: transaction.id,
            purchaseAmountCentavos: normalizedAmountCentavos, planType}, context);
          const taxResults = await TaxService.evaluateTransactionTaxes({transactionId: transaction.id,
            customerPaymentCentavos: normalizedAmountCentavos, grossAmountCentavos: normalizedAmountCentavos}, tx);

          const financial = await financialSnapshot(tx, transaction.id);
          requirePair(financial.ledger, "PAYMENT_RECEIVED", "Transaction", transaction.id,
            normalizedAmountCentavos, "CASH_PAYMONGO", "REVENUE_PREMIUM");
          if (feeAmountCentavos > 0) requirePair(financial.ledger, "PAYMONGO_FEE", "Transaction", transaction.id,
            feeAmountCentavos, "EXPENSE_PAYMENT_FEE", "CASH_PAYMONGO");
          if (financial.commission) requirePair(financial.ledger, "PARTNER_COMMISSION", "PartnerCommission", financial.commission.id,
            financial.commission.commissionAmountCentavos, "EXPENSE_PARTNER", "LIABILITY_PARTNER_PAYABLE");
          for (const tax of financial.taxes) requirePair(financial.ledger, "TAX_PROVISION", "TaxRecord", tax.id,
            tax.taxAmountCentavos, "EXPENSE_TAX", "LIABILITY_TAX_PAYABLE");
          if (financial.taxes.length !== taxResults.length || taxResults.some(tax => !financial.taxes.some(row => row.id === tax.id)) ||
              (financial.reward && financial.rewardAudits.length !== 1) ||
              financial.ledger.length !== 2 + (feeAmountCentavos > 0 ? 2 : 0) + (financial.commission ? 2 : 0) + 2 * financial.taxes.length) {
            throw new Error("PAYMENT_FINANCIAL_EFFECTS_INCOMPLETE");
          }
          await tx.accountingAuditLog.create({data: {
            action: ATOMIC_RECEIPT_ACTION, targetType: "TRANSACTION", targetId: transaction.id,
            amountCentavos: normalizedAmountCentavos, reason: "New payment and required local financial effects committed atomically.",
            metadata: JSON.parse(JSON.stringify({version: 1, transactionId: transaction.id, checkoutSessionId,
              userId, planType, source, purchaseAmountCentavos: normalizedAmountCentavos, feeAtCommit: feeAmountCentavos,
              entitlementBefore: user.paidUntil, entitlementAfter: paidUntil, financial: financial.immutable})) as Prisma.InputJsonValue,
          }});
          return {success: true, alreadyFinalized: false, transactionId: transaction.id, paidUntil};
        }, {timeout: 25_000, maxWait: 15_000, isolationLevel: "ReadCommitted"});

        for (const notice of notices) {
          try { await notice(); }
          catch { console.error("[PaymentFinalizationService] Post-commit notification failed."); }
        }
        return result;
      } catch (error) {
        if (error instanceof CheckoutIdentityChanged && attempt < 2) continue;
        throw error;
      }
    }
    throw new Error("Checkout identity resolution exhausted.");
  }
}
