// Relative Path: src/lib/accounting/idempotentTaxProvisionService.ts
/**
 * Dormant payment-finalization tax provision executor.
 * Exports canonical interfaces, types, and execution service required by
 * paymentFinalizationCoordinator and associated financial test suites.
 */

import {
  Prisma,
  type FinancialLedgerEntry,
  type TaxRecord,
} from "@prisma/client";
import { prisma } from "../prisma";
import {
  PAYMENT_FINALIZATION_V1_TAX_TYPES,
  buildPaymentFinalizationOperationKey,
  canonicalizeJson,
  computeSha256Hash,
  validateTransactionId,
  type TaxProvisionIntent,
} from "../payment/paymentFinalizationContracts";
import {
  IdempotentLedgerError,
  IdempotentLedgerService,
  isLedgerIdentityP2002Error,
} from "./idempotentLedgerService";

export type TaxProvisionExecutionErrorCode =
  | "EFFECT_NOT_FOUND"
  | "WRONG_EFFECT_TYPE"
  | "UNSUPPORTED_INTENT_VERSION"
  | "INTENT_HASH_MISMATCH"
  | "MANIFEST_LINKAGE_MISMATCH"
  | "TRANSACTION_IDENTITY_MISMATCH"
  | "TAX_CONFIG_NOT_FOUND"
  | "TAX_CONFIG_IDENTITY_MISMATCH"
  | "TAX_IDENTITY_MISMATCH"
  | "PAIR_IDENTITY_MISMATCH"
  | "PAIR_STATE_MISMATCH"
  | "TAX_RECORD_IDENTITY_CONFLICT"
  | "TAX_PROVISION_IDENTITY_CONFLICT"
  | "TAX_RECORD_PARTIAL_STATE"
  | "TAX_PROVISION_PARTIAL_STATE"
  | "LEGACY_TAX_REQUIRES_CLASSIFICATION"
  | "LEGACY_TAX_PROVISION_REQUIRES_CLASSIFICATION"
  | "LEDGER_IDENTITY_CONFLICT"
  | "CONCURRENT_IDENTITY_CONFLICT"
  | "INVALID_IMMUTABLE_INTENT"
  | "INVALID_LIFECYCLE"
  | "DATABASE_EXECUTION_FAILED"
  | "TAX_ENGINE_UNAVAILABLE";

export class TaxProvisionExecutionError extends Error {
  public readonly code: TaxProvisionExecutionErrorCode;

  constructor(
    codeOrMessage: TaxProvisionExecutionErrorCode | string,
    messageOrCode?: string | TaxProvisionExecutionErrorCode
  ) {
    const isFirstCode =
      typeof codeOrMessage === "string" &&
      /^[A-Z0-9_]+$/.test(codeOrMessage);

    const code = (
      isFirstCode ? codeOrMessage : messageOrCode
    ) as TaxProvisionExecutionErrorCode || "DATABASE_EXECUTION_FAILED";

    const message = (isFirstCode ? messageOrCode : codeOrMessage) || code;

    super(message);
    this.name = "TaxProvisionExecutionError";
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ExecuteTaxProvisionEffectParams {
  readonly transactionId: string;
  readonly taxEffectId: string;
  readonly tx?: Prisma.TransactionClient;
  readonly taxProvisionEffectId?: string;
  readonly effectId?: string;
  readonly [key: string]: unknown;
}

export type ExecuteTaxProvisionEffectResult =
  | {
      readonly outcome: "CREATED";
      readonly taxRecord: TaxRecord;
      readonly debitEntry: FinancialLedgerEntry;
      readonly creditEntry: FinancialLedgerEntry;
      readonly isReplay: false;
    }
  | {
      readonly outcome: "REPLAY";
      readonly taxRecord: TaxRecord;
      readonly debitEntry: FinancialLedgerEntry;
      readonly creditEntry: FinancialLedgerEntry;
      readonly isReplay: true;
    }
  | {
      readonly outcome: "NOT_APPLICABLE";
      readonly taxRecord: null;
      readonly debitEntry: null;
      readonly creditEntry: null;
      readonly reason: string;
      readonly isReplay: false;
    };

type LoadedTaxEffect = Prisma.PaymentFinalizationEffectGetPayload<{
  include: { finalization: { include: { transaction: true } } };
}>;

const INTENT_KEYS = [
  "effectType", "intentVersion", "status", "taxConfigId", "taxName", "taxType",
  "calculationBasis", "taxableAmountCentavos", "taxRateBasisPoints",
  "taxAmountCentavos", "debitCategory", "creditCategory",
] as const;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const POSTGRES_INTEGER_MAX = 2_147_483_647;

function fail(code: TaxProvisionExecutionErrorCode, message: string): never {
  throw new TaxProvisionExecutionError(code, message);
}

function exactIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    value === value.trim();
}

function postgresInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= POSTGRES_INTEGER_MAX;
}

function parseIntent(effect: LoadedTaxEffect): TaxProvisionIntent {
  if (effect.effectType !== "TAX_PROVISION") {
    fail("WRONG_EFFECT_TYPE", "The requested effect is not a tax provision.");
  }
  if (effect.intentVersion !== 1) {
    fail("UNSUPPORTED_INTENT_VERSION", "The tax intent version is unsupported.");
  }
  const raw = effect.intent;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("INVALID_IMMUTABLE_INTENT", "Tax intent must be an immutable JSON object.");
  }
  if (raw.intentVersion !== 1) {
    fail("UNSUPPORTED_INTENT_VERSION", "The tax intent version is unsupported.");
  }
  if (raw.effectType !== "TAX_PROVISION") {
    fail("WRONG_EFFECT_TYPE", "The tax intent effect type is inconsistent.");
  }
  if (!HASH_PATTERN.test(effect.intentHash) ||
      computeSha256Hash(canonicalizeJson(raw)) !== effect.intentHash) {
    fail("INTENT_HASH_MISMATCH", "The persisted tax intent hash is inconsistent.");
  }
  const notApplicable = raw.status === "NOT_APPLICABLE";
  const expectedKeys: readonly string[] = notApplicable
    ? [...INTENT_KEYS, "notApplicableReason"] : INTENT_KEYS;
  const keys = Object.keys(raw).sort();
  const expected = [...expectedKeys].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index]) ||
      (raw.status !== "PENDING" && !notApplicable)) {
    fail("INVALID_IMMUTABLE_INTENT", "Tax intent does not match the exact supported v1 shape.");
  }

  if (notApplicable && raw.notApplicableReason === "NO_ACTIVE_TAX_RULES") {
    if (raw.taxConfigId !== null || raw.taxName !== null || raw.taxType !== null ||
        raw.calculationBasis !== null || raw.taxableAmountCentavos !== 0 ||
        raw.taxRateBasisPoints !== null || raw.taxAmountCentavos !== 0 ||
        raw.debitCategory !== null || raw.creditCategory !== null) {
      fail("INVALID_IMMUTABLE_INTENT", "The no-active-tax intent contains financial data.");
    }
  } else {
    if (!exactIdentifier(raw.taxConfigId) || typeof raw.taxName !== "string" ||
        !PAYMENT_FINALIZATION_V1_TAX_TYPES.some(taxType => taxType === raw.taxType) ||
        (raw.calculationBasis !== "CUSTOMER_PAYMENT" && raw.calculationBasis !== "GROSS_SALE") ||
        !postgresInteger(raw.taxableAmountCentavos) || !postgresInteger(raw.taxAmountCentavos) ||
        (raw.taxRateBasisPoints !== null &&
          (!postgresInteger(raw.taxRateBasisPoints) || raw.taxRateBasisPoints > 10_000))) {
      fail("INVALID_IMMUTABLE_INTENT", "The tax intent contains unsupported economics or identity.");
    }
    if (raw.taxRateBasisPoints !== null &&
        Math.round((raw.taxableAmountCentavos * (raw.taxRateBasisPoints / 100)) / 100) !== raw.taxAmountCentavos) {
      fail("INVALID_IMMUTABLE_INTENT", "The immutable percentage tax arithmetic is inconsistent.");
    }
    if (raw.status === "PENDING") {
      if (raw.taxAmountCentavos <= 0 || raw.debitCategory !== "EXPENSE_TAX" ||
          raw.creditCategory !== "LIABILITY_TAX_PAYABLE") {
        fail("INVALID_IMMUTABLE_INTENT", "An applicable tax requires a positive balanced provision.");
      }
    } else if (raw.notApplicableReason !== "ZERO_TAX_CALCULATED" ||
        raw.taxAmountCentavos !== 0 || raw.debitCategory !== null || raw.creditCategory !== null) {
      fail("INVALID_IMMUTABLE_INTENT", "The zero-tax intent is inconsistent.");
    }
  }
  return raw as unknown as TaxProvisionIntent;
}

function validateLinkage(effect: LoadedTaxEffect, intent: TaxProvisionIntent, transactionId: string): boolean {
  const parent = effect.finalization;
  if (parent.transactionId !== transactionId || parent.transaction.id !== transactionId) {
    fail("TRANSACTION_IDENTITY_MISMATCH", "The tax effect transaction identity is inconsistent.");
  }
  if (parent.id !== effect.finalizationId || parent.manifestVersion !== 1 ||
      parent.manifestRevision !== 1 || !HASH_PATTERN.test(parent.manifestHash) ||
      parent.currency !== "PHP" || !(parent.verifiedAt instanceof Date) ||
      !Number.isFinite(parent.verifiedAt.getTime()) ||
      parent.checkoutSessionId !== parent.transaction.checkoutSessionId ||
      parent.planType !== parent.transaction.planType || effect.partnerId !== null ||
      effect.referralId !== null || effect.taxConfigId !== intent.taxConfigId) {
    fail("MANIFEST_LINKAGE_MISMATCH", "The tax effect does not match its supported manifest.");
  }
  let operationKey: string;
  try {
    operationKey = buildPaymentFinalizationOperationKey(transactionId, intent.taxConfigId === null
      ? { kind: "TAX_NONE" } : { kind: "TAX", taxConfigId: intent.taxConfigId });
  } catch {
    fail("MANIFEST_LINKAGE_MISMATCH", "The tax operation identity is invalid.");
  }
  if (effect.operationKey !== operationKey ||
      effect.effectKey !== (intent.taxConfigId === null ? "tax:none" : `tax:${intent.taxConfigId}`)) {
    fail("MANIFEST_LINKAGE_MISMATCH", "The tax operation identity is inconsistent.");
  }
  if (intent.calculationBasis === "CUSTOMER_PAYMENT" &&
      intent.taxableAmountCentavos !== parent.purchaseAmountCentavos) {
    fail("INVALID_IMMUTABLE_INTENT", "The customer-payment tax base does not match its manifest.");
  }
  if (parent.status === "MANUAL_REVIEW" || parent.transaction.status !== "PAID") {
    fail("INVALID_LIFECYCLE", "The tax effect is not executable in its current payment state.");
  }
  if (intent.status === "NOT_APPLICABLE") {
    if (effect.status !== "NOT_APPLICABLE") {
      fail("INVALID_LIFECYCLE", "The no-tax effect lifecycle is inconsistent.");
    }
  } else if (effect.status !== "PENDING" && effect.status !== "FAILED_RETRYABLE" && effect.status !== "COMPLETE") {
    fail("INVALID_LIFECYCLE", "The applicable tax effect lifecycle is inconsistent.");
  }
  return parent.status === "COMPLETE" || effect.status === "COMPLETE";
}

async function lock(client: Prisma.TransactionClient, identity: string): Promise<void> {
  await client.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))::text AS lock_result`;
}

async function loadEffect(client: Prisma.TransactionClient, id: string): Promise<LoadedTaxEffect> {
  const effect = await client.paymentFinalizationEffect.findUnique({
    where: { id }, include: { finalization: { include: { transaction: true } } },
  });
  if (!effect) fail("EFFECT_NOT_FOUND", "The requested tax provision effect was not found.");
  return effect;
}

function validateRecord(row: TaxRecord, effect: LoadedTaxEffect, intent: TaxProvisionIntent): void {
  if (row.transactionId !== effect.finalization.transactionId || row.taxConfigId !== intent.taxConfigId ||
      row.finalizationEffectId !== effect.id || row.taxableAmountCentavos !== intent.taxableAmountCentavos ||
      row.appliedRate !== (intent.taxRateBasisPoints ?? 0) / 100 || row.taxAmountCentavos !== intent.taxAmountCentavos ||
      row.calculationBasis !== intent.calculationBasis || row.partnerPayoutId !== null || row.referralPayoutId !== null ||
      !(row.effectiveDate instanceof Date) || row.effectiveDate.getTime() !== effect.finalization.verifiedAt.getTime()) {
    fail("TAX_RECORD_IDENTITY_CONFLICT", "The existing tax record does not match the immutable intent.");
  }
}

function validateLedger(rows: readonly FinancialLedgerEntry[], record: TaxRecord, effect: LoadedTaxEffect, intent: TaxProvisionIntent): void {
  if (rows.length !== 2 || new Set(rows.map(row => row.id)).size !== 2 || rows.filter(row => row.entryType === "DEBIT").length !== 1 ||
      rows.filter(row => row.entryType === "CREDIT").length !== 1) {
    fail("LEDGER_IDENTITY_CONFLICT", "The existing tax ledger pair is incomplete or inconsistent.");
  }
  const description = `Tax provision for transaction ${effect.finalization.transactionId} and tax configuration ${intent.taxConfigId}`;
  for (const row of rows) {
    const debit = row.entryType === "DEBIT";
    if (row.transactionId !== effect.finalization.transactionId || row.transactionType !== "TAX_PROVISION" ||
        row.operationKey !== effect.operationKey || row.finalizationEffectId !== effect.id ||
        row.accountCategory !== (debit ? "EXPENSE_TAX" : "LIABILITY_TAX_PAYABLE") ||
        row.amountCentavos !== intent.taxAmountCentavos || row.currency !== "PHP" ||
        row.sourceEntity !== "TaxRecord" || row.sourceId !== record.id || row.periodId !== null || row.createdBy !== null ||
        row.description !== `${description} (${debit ? "DR" : "CR"})` ||
        !(row.effectiveDate instanceof Date) || row.effectiveDate.getTime() !== effect.finalization.verifiedAt.getTime()) {
      fail("LEDGER_IDENTITY_CONFLICT", "The existing tax ledger pair does not match the immutable intent.");
    }
  }
}

function normalizeExecutionError(error: unknown): never {
  if (error instanceof TaxProvisionExecutionError) throw error;
  if (error instanceof IdempotentLedgerError) {
    switch (error.code) {
      case "LEDGER_CONCURRENT_IDENTITY_CONFLICT":
        fail("CONCURRENT_IDENTITY_CONFLICT", "A concurrent tax identity requires a fresh transaction.");
      case "LEDGER_INCONSISTENT_STATE":
      case "LEDGER_IDEMPOTENCY_MISMATCH":
        fail("LEDGER_IDENTITY_CONFLICT", "The tax ledger identity is inconsistent.");
      case "INVALID_LEDGER_AMOUNT":
      case "INVALID_LEDGER_CURRENCY":
      case "INVALID_LEDGER_EFFECTIVE_DATE":
        fail("INVALID_IMMUTABLE_INTENT", "The immutable tax ledger request is invalid.");
      default:
        fail("MANIFEST_LINKAGE_MISMATCH", "The tax ledger request identity is inconsistent.");
    }
  }
  const failure = error as { code?: unknown; meta?: { target?: unknown } } | null;
  const target = failure?.meta?.target;
  const taxIdentityConflict = failure?.code === "P2002" &&
    ((Array.isArray(target) && target.length === 1 && target[0] === "finalizationEffectId") ||
      target === "TaxRecord_finalizationEffectId_key");
  if (taxIdentityConflict || isLedgerIdentityP2002Error(error)) {
    fail("CONCURRENT_IDENTITY_CONFLICT", "A concurrent tax identity requires a fresh transaction.");
  }
  fail("DATABASE_EXECUTION_FAILED", "Database execution failed during tax provision execution.");
}

export class IdempotentTaxProvisionService {
  /**
   * Primary executor for payment-finalization tax provision effects.
   */
  public static async executeTaxProvisionEffect(
    params: ExecuteTaxProvisionEffectParams
  ): Promise<ExecuteTaxProvisionEffectResult> {
    try {
      let transactionId: string;
      try {
        if (!exactIdentifier(params.transactionId)) throw new Error("invalid identity");
        transactionId = validateTransactionId(params.transactionId);
        if (transactionId !== params.transactionId) throw new Error("noncanonical identity");
      } catch {
        fail("TRANSACTION_IDENTITY_MISMATCH", "The requested transaction identity is invalid.");
      }
      if (!exactIdentifier(params.taxEffectId)) {
        fail("EFFECT_NOT_FOUND", "The requested tax provision effect was not found.");
      }
      if ((params.effectId !== undefined && params.effectId !== params.taxEffectId) ||
          (params.taxProvisionEffectId !== undefined && params.taxProvisionEffectId !== params.taxEffectId)) {
        fail("MANIFEST_LINKAGE_MISMATCH", "The tax effect aliases identify different effects.");
      }
      if (params.tx) return await this.executeInsideTransaction(transactionId, params.taxEffectId, params.tx);
      return await prisma.$transaction(
        tx => this.executeInsideTransaction(transactionId, params.taxEffectId, tx),
        { isolationLevel: "ReadCommitted" }
      );
    } catch (error) {
      // Never read through an aborted caller transaction or catch-and-adopt a P2002.
      return normalizeExecutionError(error);
    }
  }

  private static async executeInsideTransaction(
    transactionId: string, effectId: string, client: Prisma.TransactionClient
  ): Promise<ExecuteTaxProvisionEffectResult> {
    await lock(client, transactionId);
    await lock(client, `tax-provision:effect:${effectId}`);
    const preliminary = await loadEffect(client, effectId);
    const preliminaryIntent = parseIntent(preliminary);
    validateLinkage(preliminary, preliminaryIntent, transactionId);
    // Copy identity primitives before later reads; a locked reload is authoritative.
    const preliminaryConfigId = preliminaryIntent.taxConfigId;
    const preliminaryOperationKey = preliminary.operationKey;
    await lock(client, `ledger:operation:${preliminaryOperationKey}`);
    await lock(client, `ledger:effect:${effectId}`);
    await client.$queryRaw`SELECT "id" FROM "PaymentFinalizationEffect" WHERE "id" = ${effectId} FOR UPDATE`;
    const effect = await loadEffect(client, effectId);
    const intent = parseIntent(effect);
    if (intent.taxConfigId !== preliminaryConfigId || effect.operationKey !== preliminaryOperationKey) {
      fail("TAX_IDENTITY_MISMATCH", "Tax identity changed during locked effect resolution.");
    }
    const replayOnly = validateLinkage(effect, intent, transactionId);
    // A partial refund may retain PAID. Inspect canonical reversal evidence under
    // the common root lock instead of treating the mutable status as sufficient.
    const reversals = await client.financialLedgerEntry.findMany({
      where: { transactionId, transactionType: { in: ["REFUND_REVERSAL", "CHARGEBACK_REVERSAL"] } },
      select: { id: true }, take: 1,
    });
    if (reversals.length > 0) {
      fail("INVALID_LIFECYCLE", "A reversed payment requires explicit tax classification.");
    }
    if (intent.taxConfigId !== null) {
      const config = await client.taxConfiguration.findUnique({ where: { id: intent.taxConfigId }, select: { id: true } });
      if (!config) fail("TAX_CONFIG_NOT_FOUND", "The referenced tax configuration was not found.");
      if (config.id !== intent.taxConfigId) fail("TAX_CONFIG_IDENTITY_MISMATCH", "Tax configuration identity is inconsistent.");
    }

    const readRecords = async () => {
      const byEffect = await client.taxRecord.findUnique({ where: { finalizationEffectId: effectId } });
      const byTransactionConfig = await client.taxRecord.findMany({
        where: { transactionId, ...(intent.taxConfigId === null ? {} : { taxConfigId: intent.taxConfigId }) }, orderBy: { id: "asc" },
      });
      return { byEffect, byTransactionConfig };
    };
    const preliminaryRecords = await readRecords();
    const recordIds = [...new Set([
      ...(preliminaryRecords.byEffect ? [preliminaryRecords.byEffect.id] : []),
      ...preliminaryRecords.byTransactionConfig.map(row => row.id),
    ])].sort();
    for (const id of recordIds) await client.$queryRaw`SELECT "id" FROM "TaxRecord" WHERE "id" = ${id} FOR UPDATE`;
    const { byEffect, byTransactionConfig } = await readRecords();
    const byOperation = await client.financialLedgerEntry.findMany({ where: { operationKey: effect.operationKey }, orderBy: { entryType: "asc" } });
    const byLedgerEffect = await client.financialLedgerEntry.findMany({ where: { finalizationEffectId: effectId }, orderBy: { entryType: "asc" } });
    const unclassifiedLedger = await client.financialLedgerEntry.findMany({ where: {
      transactionId, transactionType: "TAX_PROVISION", OR: [{ operationKey: null }, { finalizationEffectId: null }],
    } });
    if (unclassifiedLedger.length > 0) fail("LEGACY_TAX_PROVISION_REQUIRES_CLASSIFICATION", "Legacy tax ledger evidence requires explicit classification.");

    if (intent.status === "NOT_APPLICABLE") {
      if (byEffect || byTransactionConfig.length || byOperation.length || byLedgerEffect.length) {
        fail("TAX_PROVISION_IDENTITY_CONFLICT", "A no-tax intent has unexpected financial evidence.");
      }
      return { outcome: "NOT_APPLICABLE", taxRecord: null, debitEntry: null, creditEntry: null,
        reason: intent.notApplicableReason as string, isReplay: false };
    }
    if (byTransactionConfig.length > 1) fail("TAX_RECORD_IDENTITY_CONFLICT", "Duplicate transaction/config tax records require review.");
    if (byEffect) validateRecord(byEffect, effect, intent);
    if (byTransactionConfig.length === 1 && byTransactionConfig[0].finalizationEffectId === null) {
      fail("LEGACY_TAX_REQUIRES_CLASSIFICATION", "Legacy tax records require explicit classification.");
    }
    if ((byEffect && (byTransactionConfig.length !== 1 || byTransactionConfig[0].id !== byEffect.id)) ||
        (!byEffect && byTransactionConfig.length !== 0)) {
      fail("TAX_RECORD_IDENTITY_CONFLICT", "Tax record identities disagree.");
    }
    const anyLedger = byOperation.length > 0 || byLedgerEffect.length > 0;
    if ((byEffect !== null) !== anyLedger) fail("TAX_RECORD_PARTIAL_STATE", "Tax domain and ledger evidence are only partially present.");
    if (byEffect) {
      if (byOperation.length !== 2 || byLedgerEffect.length !== 2 ||
          new Set(byOperation.map(row => row.id)).size !== 2 || new Set(byLedgerEffect.map(row => row.id)).size !== 2 ||
          byLedgerEffect.some(row => !byOperation.some(other => other.id === row.id))) {
        fail("LEDGER_IDENTITY_CONFLICT", "Tax ledger identity sets disagree.");
      }
      validateLedger(byOperation, byEffect, effect, intent);
    } else if (replayOnly) {
      fail("INVALID_LIFECYCLE", "A completed tax lifecycle cannot create fresh financial evidence.");
    } else if (effect.finalization.origin !== "NEW_PAYMENT") {
      fail("LEGACY_TAX_REQUIRES_CLASSIFICATION", "Legacy finalization tax effects require explicit classification.");
    }
    const taxConfigId = intent.taxConfigId;
    if (taxConfigId === null || intent.calculationBasis === null) fail("INVALID_IMMUTABLE_INTENT", "An applicable tax requires a configuration and basis.");
    const record = byEffect ?? await client.taxRecord.create({ data: {
      transactionId, taxConfigId, finalizationEffectId: effectId,
      taxableAmountCentavos: intent.taxableAmountCentavos, appliedRate: (intent.taxRateBasisPoints ?? 0) / 100,
      taxAmountCentavos: intent.taxAmountCentavos, calculationBasis: intent.calculationBasis,
      status: "PROVISIONED", effectiveDate: effect.finalization.verifiedAt,
      partnerPayoutId: null, referralPayoutId: null,
    } });
    validateRecord(record, effect, intent);
    const pair = await IdempotentLedgerService.postBalancedDoubleEntryIdempotent({
      transactionId, finalizationEffectId: effectId, operation: { kind: "TAX", taxConfigId },
      operationKey: effect.operationKey, transactionType: "TAX_PROVISION",
      debitCategory: "EXPENSE_TAX", creditCategory: "LIABILITY_TAX_PAYABLE",
      amountCentavos: intent.taxAmountCentavos, currency: "PHP", sourceEntity: "TaxRecord", sourceId: record.id,
      description: `Tax provision for transaction ${transactionId} and tax configuration ${taxConfigId}`,
      effectiveDate: effect.finalization.verifiedAt, periodId: null, createdBy: null,
    }, client);
    if (pair.isReplay !== (byEffect !== null)) fail("TAX_PROVISION_PARTIAL_STATE", "Tax record and ledger creation/replay outcomes disagree.");
    validateLedger([pair.debitEntry, pair.creditEntry], record, effect, intent);
    return byEffect
      ? { outcome: "REPLAY", taxRecord: record, debitEntry: pair.debitEntry, creditEntry: pair.creditEntry, isReplay: true }
      : { outcome: "CREATED", taxRecord: record, debitEntry: pair.debitEntry, creditEntry: pair.creditEntry, isReplay: false };
  }

  public static async executeTaxProvisionAndLiability(
    params: ExecuteTaxProvisionEffectParams
  ): Promise<ExecuteTaxProvisionEffectResult> {
    return this.executeTaxProvisionEffect(params);
  }

  public static async executeTaxProvision(
    params: ExecuteTaxProvisionEffectParams
  ): Promise<ExecuteTaxProvisionEffectResult> {
    return this.executeTaxProvisionEffect(params);
  }

  public static async execute(
    params: ExecuteTaxProvisionEffectParams
  ): Promise<ExecuteTaxProvisionEffectResult> {
    return this.executeTaxProvisionEffect(params);
  }
}
