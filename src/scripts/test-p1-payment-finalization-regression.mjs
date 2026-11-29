// Source-only P1 payment regression. Fixed imports, no dotenv, real Prisma client,
// environment values, database, provider, notification transport or HTTP runtime.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EVIDENCE = path.join(ROOT, 'qa-audit-reports/20261104-p1-payment-remediation/evidence');
const baselineOnly = process.argv.includes('--baseline-only');
const paths = {
  legacy: 'src/lib/payment/paymentFinalizationService.ts',
  coordinator: 'src/lib/payment/paymentFinalizationCoordinator.ts',
  refund: 'src/lib/payment/refundService.ts',
  contracts: 'src/lib/payment/paymentFinalizationContracts.ts',
  tax: 'src/lib/accounting/idempotentTaxProvisionService.ts',
  ledger: 'src/lib/accounting/idempotentLedgerService.ts',
};
const bytes = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const baseline = label => fs.readFileSync(path.join(EVIDENCE, `test-baseline-${label}.ts.txt`), 'utf8');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const results = [];
let checks = 0, globalClientAccesses = 0;
const assert = (value, label) => { checks++; if (!value) throw new Error(label); };
const clone = value => structuredClone(value);
const unavailable = new Proxy({}, { get() { globalClientAccesses++; throw new Error('FORBIDDEN_GLOBAL_DATABASE_CLIENT'); } });
class KnownRequestError extends Error { constructor(message, { code, meta } = {}) { super(message); this.code = code; this.meta = meta; } }
class DomainError extends Error { constructor(a, b) { super(b || a); this.code = /^[A-Z_]+$/.test(a) ? a : b; } }
const prismaTypes = { Prisma: { PrismaClientKnownRequestError: KnownRequestError, JsonNull: Object.freeze({ synthetic: 'JsonNull' }) } };
const categoryLogs = [];
const consoleAdapter = Object.fromEntries(['log', 'warn', 'error'].map(key => [key, (...items) => { categoryLogs.push({ level: key, category: typeof items[0] === 'string' ? items[0].split(':')[0].slice(0, 90) : 'NONSTRING_ERROR' }); }]));
// One realm preserves the production contract's deliberate plain-object check.
// Each CommonJS module still receives a separate lexical wrapper/allowlist.
const realm = vm.createContext({ console: consoleAdapter, Date, Map, Set, Error });
realm.structuredClone = new vm.Script(`(function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  const result = {}; for (const key of Object.keys(value)) result[key] = clone(value[key]); return result;
})`).runInContext(realm);
function load(text, bindings, label) {
  const loadedModule = { exports: {} };
  const require = specifier => {
    if (!Object.hasOwn(bindings, specifier)) throw new Error(`IMPORT_NOT_ALLOWLISTED:${specifier}`);
    return bindings[specifier];
  };
  const code = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  const wrapper = new vm.Script(`(function(module,exports,require){${code}\n})`, { filename: `CLOSED_VM/${label}` }).runInContext(realm, { timeout: 10000 });
  wrapper(loadedModule, loadedModule.exports, require);
  return loadedModule.exports;
}
const contracts = load(bytes(paths.contracts), { crypto }, paths.contracts);
const errorBindings = {
  '@prisma/client': prismaTypes,
  '@/lib/prisma': { prisma: unavailable }, '../prisma': { prisma: unavailable },
  '@/lib/payment/paymentFinalizationContracts': contracts,
  '@/lib/accounting/idempotentLedgerService': { IdempotentLedgerError: DomainError, IdempotentLedgerService: unavailable },
  '@/lib/referral/idempotentReferralRewardService': { ReferralRewardExecutionError: DomainError, IdempotentReferralRewardService: unavailable },
  '@/lib/accounting/idempotentPartnerCommissionService': { PartnerCommissionExecutionError: DomainError, IdempotentPartnerCommissionService: unavailable },
  '@/lib/accounting/idempotentTaxProvisionService': { TaxProvisionExecutionError: DomainError, IdempotentTaxProvisionService: unavailable },
  '@/lib/accounting/idempotentReconciliationService': { ReconciliationExecutionError: DomainError, IdempotentReconciliationService: unavailable },
};
function declarations(text, wanted) {
  const ast = ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const chosen = [];
  for (const statement of ast.statements) {
    const name = statement.name?.text;
    const variables = ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(d => d.name.text) : [];
    if ((name && wanted.includes(name)) || variables.some(n => wanted.includes(n))) chosen.push(statement.getText(ast));
  }
  const found = new Set(chosen.flatMap(s => [...s.matchAll(/(?:function|class|const|let)\s+(\w+)/g)].map(m => m[1])));
  for (const name of wanted) if (!found.has(name)) throw new Error(`FIXTURE_DECLARATION_MISSING:${name}`);
  // No import, runSuite, dynamic import or top-level test invocation survives.
  return chosen.join('\n') + `\nmodule.exports = {${wanted.join(',')}};`;
}
const coordinatorFixtureNames = ['fixed', 'NOW', 'IDS', 'EFFECT_KEYS', 'effectId', 'operationKey', 'makeTransaction', 'makeEffect', 'buildEffects', 'compareManifestEffects', 'rootHash', 'refreshHashes', 'makeParent', 'cloneParent', 'sameValue', 'matchesWhere', 'isPlainObject', 'applyData', 'fakeLedgerResult', 'fakeReferralResult', 'fakePartnerResult', 'fakeTaxResult', 'fakeReconciliationResult', 'MockCoordinatorStore', 'terminalExcept'];
const fixture = load(`const {buildPaymentFinalizationOperationKey,canonicalizeJson,computeSha256Hash}=require('contracts');\n` + declarations(bytes('src/scripts/test-payment-finalization-coordinator.ts'), coordinatorFixtureNames), { contracts }, 'STATIC_SELECTED_EXISTING_COORDINATOR_FIXTURE_DECLARATIONS');
const { MockCoordinatorStore, IDS, NOW, refreshHashes, terminalExcept } = fixture;
function coordinatorRuntime(store, original = false) {
  const actual = load(original ? baseline('coordinator') : bytes(paths.coordinator), errorBindings, original ? 'BASELINE_COORDINATOR' : paths.coordinator);
  return actual.createPaymentFinalizationCoordinatorForTesting(store.dependencies);
}
const execute = (store, original = false, now = NOW) => coordinatorRuntime(store, original).executeFinalization({ finalizationId: IDS.finalization, workerId: 'synthetic-worker', now });

async function group(spec, name, category, operation) {
  const start = checks;
  try { const detail = await operation(); results.push({ spec, name, category, status: 'PASS', assertions: checks - start, detail }); }
  catch (error) { results.push({ spec, name, category, status: 'FAIL', assertions: checks - start, error: error instanceof Error ? error.message : 'REDACTED_ERROR' }); }
}

function legacyHarness({ fail = null, refundBeforeReferral = false } = {}) {
  let state = { transaction: null, user: { id: 'user_p1_synthetic', isPaid: false, paidUntil: null }, ledger: [], referrals: [], partners: [], taxes: [] };
  const calls = [], locks = [];
  let attempts = 0;
  function reject(kind) { calls.push(kind); if (kind === fail) throw new Error('SYNTHETIC_FINANCIAL_FAILURE'); }
  const tx = {
    $queryRaw: async (_strings, ...values) => { locks.push(values[0]); return []; },
    transaction: {
      findUnique: async () => clone(state.transaction),
      upsert: async ({ create, update }) => { state.transaction = state.transaction ? { ...state.transaction, ...update } : { id: 'txn_p1_synthetic', ...create }; return clone(state.transaction); },
      update: async ({ data }) => { Object.assign(state.transaction, data); return clone(state.transaction); },
    },
    user: { findUnique: async () => clone(state.user), update: async ({ data }) => { Object.assign(state.user, data); return clone(state.user); } },
    financialLedgerEntry: { findFirst: async ({ where }) => state.ledger.find(x => Object.entries(where).every(([k, v]) => x[k] === v)) || null },
    accountingAuditLog: { create: async () => ({}) },
  };
  const db = { ...tx, $transaction: async operation => { const before = clone(state); attempts++; try { return await operation(tx); } catch (error) { state = before; throw error; } } };
  const bindings = {
    '@/lib/prisma': { prisma: db },
    '@/lib/accounting/ledgerService': { LedgerService: {
      recordPaymentReceived: async ({ transactionId, amountCentavos }) => { reject('PAYMENT'); state.ledger.push({ transactionId, amountCentavos, transactionType: 'PAYMENT_RECEIVED', entryType: 'DEBIT' }, { transactionId, amountCentavos, transactionType: 'PAYMENT_RECEIVED', entryType: 'CREDIT' }); },
      recordPaymentFee: async ({ transactionId, feeAmountCentavos }) => { reject('FEE'); state.ledger.push({ transactionId, transactionType: 'PAYMONGO_FEE', sourceEntity: 'Transaction', sourceId: transactionId, entryType: 'DEBIT', amountCentavos: feeAmountCentavos }); },
    } },
    '@/lib/referral/referralService': { ReferralService: { qualifyReferralPayment: async params => { if (refundBeforeReferral) { state.transaction.status = 'REFUNDED'; calls.push('SYNTHETIC_REFUND_COMMITTED'); } reject('REFERRAL'); state.referrals.push(params); } } },
    '@/lib/accounting/partnerService': { PartnerService: { qualifyPartnerPayment: async params => { reject('PARTNER'); state.partners.push(params); } } },
    '@/lib/accounting/taxService': { TaxService: { evaluateTransactionTaxes: async params => { reject('TAX'); state.taxes.push(params); } } },
  };
  const actual = load(baseline('legacy-finalizer'), bindings, 'HEAD_BASELINE_LEGACY_FINALIZER').PaymentFinalizationService;
  const params = { userId: state.user.id, checkoutSessionId: 'cs_p1_synthetic', planType: '1_MONTH', purchaseAmountCentavos: 9900, expectedAmountCentavos: 9900, expectedCurrency: 'PHP', providerCurrency: 'PHP', source: 'WEBHOOK' };
  return { actual, params, calls, locks, get state() { return state; }, get transactionAttempts() { return attempts; } };
}

for (const fail of ['PAYMENT', 'REFERRAL', 'PARTNER', 'TAX']) await group(fail === 'PAYMENT' ? 'PAY-01' : 'PAY-02', `HEAD legacy ${fail} failure then replay loses work`, 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = legacyHarness({ fail }); const first = await h.actual.finalizeVerifiedPayment(h.params); const entitlement = h.state.user.paidUntil.toISOString(); const beforeReplayCalls = h.calls.length;
  const replay = await h.actual.finalizeVerifiedPayment({ ...h.params, source: 'VERIFY_POLL' });
  assert(first.success && replay.success && replay.alreadyFinalized, 'baseline returns success despite missing effect');
  assert(h.state.transaction.status === 'PAID' && h.state.user.isPaid, 'baseline commits PAID and grant');
  assert(h.calls.length === beforeReplayCalls && h.state.user.paidUntil.toISOString() === entitlement, 'replay skips missing work without extending again');
  const missing = fail === 'PAYMENT' ? h.state.ledger.length === 0 : fail === 'REFERRAL' ? h.state.referrals.length === 0 : fail === 'PARTNER' ? h.state.partners.length === 0 : h.state.taxes.length === 0;
  assert(missing, 'selected baseline result remains missing');
  return { firstSuccess: true, replaySuccess: true, paidAndGrantCommitted: true, failedEffectStillMissing: true, expectedSecurityInvariant: 'FAIL_REPRODUCED', liveFacadeSourceEquivalentIgnoringCheckoutLineEndings: bytes(paths.legacy).replaceAll('\r\n', '\n') === baseline('legacy-finalizer').replaceAll('\r\n', '\n') };
});
await group('PAY-03', 'HEAD mixed-source replay shares paid identity but cannot repair missing ledger', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = legacyHarness({ fail: 'PAYMENT' }); const first = await h.actual.finalizeVerifiedPayment({ ...h.params, source: 'VERIFY_POLL' }); const again = await h.actual.finalizeVerifiedPayment({ ...h.params, source: 'WEBHOOK' });
  assert(first.transactionId === again.transactionId && h.state.ledger.length === 0, 'both source labels return same identity with lost ledger'); assert(h.transactionAttempts === 2, 'both actual facade calls executed');
  return { expectedSecurityInvariant: 'FAIL_REPRODUCED', routeAliasExecution: 'BLOCKED_NOT_RUN', scope: 'Actual service with WEBHOOK/VERIFY_POLL inputs, not HTTP aliases or provider callbacks' };
});
await group('PAY-07', 'HEAD legacy continues accrual after simulated committed refund', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = legacyHarness({ refundBeforeReferral: true }); const r = await h.actual.finalizeVerifiedPayment(h.params);
  assert(r.success && h.state.transaction.status === 'REFUNDED', 'legacy returns success across controlled refund boundary'); assert(h.state.referrals.length === 1 && h.state.partners.length === 1 && h.state.taxes.length === 1, 'legacy invokes late effects despite refunded state');
  return { expectedSecurityInvariant: 'FAIL_REPRODUCED', actualRefundServiceExecuted: false, scope: 'Controlled dependency seam models refund-committed state; not PostgreSQL concurrency' };
});

function pendingTaxStore() { const store = new MockCoordinatorStore(); terminalExcept(store, ['tax:' + IDS.tax, 'reconciliation']); return store; }
function receiptStore({ fixed = false, tamper = null } = {}) {
  const store = pendingTaxStore(); const effect = store.effect('tax:' + IDS.tax);
  if (fixed) { effect.intent.taxRateBasisPoints = null; effect.intent.taxAmountCentavos = 500; refreshHashes(store.parent); }
  const intent = effect.intent;
  const record = { id: 'tax_receipt_synthetic', transactionId: IDS.transaction, finalizationEffectId: effect.id, taxConfigId: IDS.tax,
    taxableAmountCentavos: intent.taxableAmountCentavos, taxAmountCentavos: intent.taxAmountCentavos, calculationBasis: intent.calculationBasis,
    appliedRate: fixed ? 0 : intent.taxRateBasisPoints / 100, status: 'PROVISIONED', effectiveDate: NOW, partnerPayoutId: null, referralPayoutId: null };
  const pair = ['DEBIT', 'CREDIT'].map(entryType => ({ id: 'tax_leg_' + entryType, entryType,
    accountCategory: entryType === 'DEBIT' ? 'EXPENSE_TAX' : 'LIABILITY_TAX_PAYABLE', transactionId: IDS.transaction,
    finalizationEffectId: effect.id, operationKey: effect.operationKey, transactionType: 'TAX_PROVISION', currency: 'PHP',
    amountCentavos: intent.taxAmountCentavos, sourceEntity: 'TaxRecord', sourceId: record.id, effectiveDate: NOW, periodId: null, createdBy: null }));
  const returned = { outcome: 'CREATED', taxRecord: clone(record), debitEntry: clone(pair[0]), creditEntry: clone(pair[1]), isReplay: false };
  let persistedRecord = record, persistedPair = pair, executorCalls = 0, persistedReads = 0;
  if (tamper === 'missing-record') persistedRecord = null;
  if (tamper === 'missing-pair') persistedPair = [];
  if (tamper === 'half-pair') persistedPair = [pair[0]];
  if (tamper === 'extra-leg') persistedPair.push({ ...pair[1], id: 'unexpected-third-leg' });
  if (tamper === 'wrong-pair-amount') pair[1].amountCentavos++;
  if (tamper === 'wrong-operation-key') pair[1].operationKey += ':unapproved';
  if (tamper === 'wrong-source') pair[1].sourceId = 'other-tax-record';
  if (tamper === 'wrong-currency') pair[1].currency = 'USD';
  if (tamper === 'wrong-tax-amount') record.taxAmountCentavos++;
  if (tamper === 'wrong-tax-config') record.taxConfigId = 'another-config';
  if (tamper === 'wrong-tax-date') record.effectiveDate = new Date(NOW.getTime() + 1000);
  if (tamper === 'partner-payout-linked-tax') record.partnerPayoutId = 'unrelated-partner-payout';
  if (tamper === 'referral-payout-linked-tax') record.referralPayoutId = 'unrelated-referral-payout';
  if (tamper === 'wrong-period') pair[1].periodId = 'unapproved-period';
  if (tamper === 'wrong-created-by') pair[1].createdBy = 'unapproved-creator';
  if (tamper === 'wrong-returned-id') returned.taxRecord.id = 'fabricated-result-id';
  const makeTx = store.makeTransactionClient.bind(store);
  store.makeTransactionClient = ops => {
    const tx = makeTx(ops);
    tx.taxRecord = { findUnique: async args => { assert(args.where.finalizationEffectId === effect.id, 'receipt read uses effect unique identity'); persistedReads++; return persistedRecord; } };
    tx.financialLedgerEntry.findMany = async args => { assert(args.where.OR?.some(x => x.operationKey === effect.operationKey) && args.where.OR?.some(x => x.finalizationEffectId === effect.id), 'pair query detects collisions across both identities'); persistedReads++; return persistedPair; };
    return tx;
  };
  store.dependencies.executeTax = async () => { executorCalls++; return returned; };
  return { store, get executorCalls() { return executorCalls; }, get persistedReads() { return persistedReads; }, get recordCount() { return persistedRecord ? 1 : 0; }, get pairCount() { return persistedPair.length; } };
}
await group('PAY-15', 'HEAD coordinator marks applicable pending tax complete on NOT_APPLICABLE', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const store = pendingTaxStore(); store.dependencies.executeTax = async () => ({ outcome: 'NOT_APPLICABLE', taxRecord: null, debitEntry: null, creditEntry: null, reason: 'SYNTHETIC_OLD_NOOP', isReplay: false });
  const r = await execute(store, true); assert(r.outcome === 'COMPLETE' && store.effect('tax:' + IDS.tax).status === 'COMPLETE', 'baseline coordinator incorrectly accepts applicable tax NA');
  return { expectedSecurityInvariant: 'FAIL_REPRODUCED', actualCoordinator: true, actualTaxExecutor: false };
});

function refundHarness(original, { changedIdentity = false, disappeared = false } = {}) {
  const events = []; let afterCheckout = false, writes = 0;
  const old = { id: 'txn_p1_synthetic', checkoutSessionId: 'cs_p1_synthetic', status: 'PAID', grossAmountCentavos: 9900, user: null, referralReward: null, partnerCommission: null };
  const fresh = { ...old, grossAmountCentavos: 10000, referralReward: { id: 'fresh-referral' }, partnerCommission: { id: 'fresh-commission' } };
  const tx = {
    $queryRaw: async (_strings, ...values) => { const value = values[0]; events.push({ kind: 'lock', value }); if (value === old.checkoutSessionId) afterCheckout = true; return []; },
    transaction: { findUnique: async args => { events.push({ kind: 'read', select: args.select || null, include: args.include || null, afterCheckout }); if (afterCheckout && disappeared) return null; const found = clone(afterCheckout ? fresh : old); if (afterCheckout && changedIdentity) found.checkoutSessionId = 'cs_conflicting_identity'; return args.select ? Object.fromEntries(Object.keys(args.select).filter(k => args.select[k]).map(k => [k, found[k]])) : found; } },
    financialLedgerEntry: { findFirst: async () => { events.push({ kind: 'canonical-replay-check' }); return { id: 'canonical-refund-existing' }; } },
  };
  const db = { $transaction: async operation => operation(tx) };
  const actual = load(original ? baseline('refund') : bytes(paths.refund), { '@/lib/prisma': { prisma: db }, '@/lib/accounting/ledgerService': { LedgerService: new Proxy({}, { get() { writes++; throw new Error('UNEXPECTED_REFUND_WRITE'); } }) }, '@/lib/accounting/partnerAuditService': { PartnerAuditService: unavailable }, '@/lib/payment/refundHistorySafety': { isExactPayMongoPaymentIdListRejection: () => false } }, original ? 'BASELINE_REFUND' : paths.refund).RefundService;
  return { actual, events, get writes() { return writes; }, params: { transactionId: old.id, refund: { id: 'ref_p1_synthetic', type: 'refund', attributes: { amount: 9900, currency: 'PHP', status: 'succeeded', payment_id: 'pay_p1_synthetic' } }, payment: { id: 'pay_p1_synthetic', type: 'payment', attributes: { amount: 9900, currency: 'PHP', status: 'paid' } } } };
}
await group('PAY-09', 'HEAD refund reads full financial relations before checkout and never reloads', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = refundHarness(true); await h.actual.processSingleRefundUnderLock(h.params);
  assert(h.events[0].kind === 'lock' && h.events[0].value === h.params.transactionId, 'root first baseline');
  assert(h.events.some(x => x.kind === 'read' && x.include && !x.afterCheckout) && !h.events.some(x => x.kind === 'read' && x.afterCheckout), 'baseline stale relation snapshot reproduced');
  return { expectedSecurityInvariant: 'FAIL_REPRODUCED', events: h.events };
});

if (!baselineOnly) {
  await group('PAY-15', 'current coordinator rejects applicable tax NOT_APPLICABLE', 'CURRENT_DORMANT_ORCHESTRATION_L', async () => {
    const store = pendingTaxStore(); store.dependencies.executeTax = async () => ({ outcome: 'NOT_APPLICABLE', taxRecord: null, debitEntry: null, creditEntry: null, reason: 'SYNTHETIC_IMPOSSIBLE_NA', isReplay: false });
    const r = await execute(store); assert(r.outcome === 'MANUAL_REVIEW' && store.effect('tax:' + IDS.tax).status !== 'COMPLETE', 'applicable pending tax cannot falsely complete on NA'); return { outcome: r.outcome, errorCode: r.errorCode };
  });
  await group('PAY-15', 'current coordinator rejects fabricated CREATED without persisted record', 'CURRENT_DORMANT_ORCHESTRATION_L', async () => {
    const store = pendingTaxStore(); const makeTx = store.makeTransactionClient.bind(store); store.makeTransactionClient = ops => { const tx = makeTx(ops); tx.taxRecord = { findUnique: async () => null }; tx.financialLedgerEntry.findMany = async () => []; return tx; };
    const r = await execute(store); assert(r.outcome !== 'COMPLETE' && store.effect('tax:' + IDS.tax).status !== 'COMPLETE', 'empty successful executor cannot prove tax persistence'); return { outcome: r.outcome, errorCode: r.errorCode };
  });
  for (const tamper of ['missing-record', 'missing-pair', 'half-pair', 'extra-leg', 'wrong-pair-amount', 'wrong-operation-key', 'wrong-source', 'wrong-currency', 'wrong-tax-amount', 'wrong-tax-config', 'wrong-tax-date', 'wrong-returned-id', 'partner-payout-linked-tax', 'referral-payout-linked-tax', 'wrong-period', 'wrong-created-by']) await group('PAY-15', `current coordinator rejects persisted receipt ${tamper}`, 'CURRENT_DORMANT_RECEIPT_VALIDATION_L', async () => {
    const h = receiptStore({ tamper }); const r = await execute(h.store);
    assert(r.outcome === 'MANUAL_REVIEW' && r.errorCode === 'INVALID_IMMUTABLE_INTENT', 'inconsistent persisted receipt requires manual review');
    assert(h.store.effect('tax:' + IDS.tax).status !== 'COMPLETE' && h.persistedReads > 0, 'independent persisted verification occurs before COMPLETE');
    return { outcome: r.outcome, errorCode: r.errorCode, persistedReads: h.persistedReads, actualTaxExecutor: false };
  });
  for (const fixed of [false, true]) await group('PAY-15', `current coordinator accepts exact persisted ${fixed ? 'fixed' : 'percentage'} tax receipt then replay skips executor`, 'CURRENT_DORMANT_RECEIPT_VALIDATION_L', async () => {
    const h = receiptStore({ fixed }); const first = await execute(h.store); const replay = await execute(h.store);
    assert(first.outcome === 'COMPLETE' && h.store.effect('tax:' + IDS.tax).status === 'COMPLETE', 'valid tax result completes with real persisted-shape proof');
    assert(replay.outcome === 'ALREADY_COMPLETE' && h.executorCalls === 1, 'completed replay never calls executor again');
    assert(h.recordCount === 1 && h.pairCount === 2 && h.persistedReads === 2, 'one exact record and balanced pair verified');
    return { firstOutcome: first.outcome, replayOutcome: replay.outcome, recordCount: h.recordCount, ledgerLegCount: h.pairCount, actualTaxExecutor: false };
  });
  for (const kind of ['REFERRAL', 'PARTNER_PAIR', 'TAX']) await group('PAY-02', `current ${kind} partial write rolls back with retry state`, 'CURRENT_DORMANT_ORCHESTRATION_L', async () => {
    const store = new MockCoordinatorStore(); const runnable = kind === 'REFERRAL' ? ['referral'] : kind === 'PARTNER_PAIR' ? ['partner-commission', 'partner-liability'] : ['tax:' + IDS.tax]; terminalExcept(store, runnable); store.failNext(kind, new KnownRequestError('synthetic retryable failure', { code: 'P2034' }), true);
    const r = await execute(store); assert(r.outcome === 'RETRY_SCHEDULED', 'retryable error persists retry state'); assert(!store.domainWrites.some(x => x.endsWith(':PARTIAL')), 'in-memory transaction rolls back partial effect'); assert(store.parent.effects.filter(x => runnable.includes(x.effectKey)).every(x => x.status === 'FAILED_RETRYABLE'), 'all affected effects retain retry state');
    return { outcome: r.outcome, scope: 'Explicit clone/rollback transaction double, not PostgreSQL durability' };
  });
  for (const reversedStatus of ['REFUNDED', 'PAID']) await group('PAY-07', `current fresh reversal guard prevents accrual when status ${reversedStatus}`, 'CURRENT_DORMANT_ORCHESTRATION_L', async () => {
    const store = new MockCoordinatorStore({ transactionStatus: reversedStatus }); store.reversalCount = 1;
    const r = await execute(store); assert(r.outcome === 'MANUAL_REVIEW' && r.errorCode === 'REFUND_CONFLICT', 'canonical reversal wins even if PAID remains'); assert(store.invocations.length === 0 && store.domainWrites.length === 0, 'no downstream payable effect');
    assert(store.transactionOperations.flat().some(x => x.startsWith('root:')), 'actual coordinator takes root boundary'); return { outcome: r.outcome, errorCode: r.errorCode, rootBeforeFreshRead: store.transactionOperations.some(ops => ops[0]?.startsWith('root:') && ops.includes('parent:find') && ops.includes('refund:count')) };
  });
  await group('PAY-08', 'current refund root then checkout then full fresh reload precedes replay return', 'CURRENT_REFUND_ORCHESTRATION_L', async () => {
    const h = refundHarness(false); const r = await h.actual.processSingleRefundUnderLock(h.params);
    const locks = h.events.filter(x => x.kind === 'lock'); const reads = h.events.filter(x => x.kind === 'read');
    assert(locks[0]?.value === h.params.transactionId && locks[1]?.value === 'cs_p1_synthetic', 'root→checkout lock call order'); assert(reads[0]?.select && !reads[0]?.include, 'initial hint selects identity only'); assert(reads.some(x => x.afterCheckout && x.include?.referralReward && x.include?.partnerCommission), 'authoritative full relations reloaded after checkout'); assert(r.status === 'ALREADY_PROCESSED' && h.writes === 0, 'canonical refund replay idempotency preserved');
    return { outcome: r.status, events: h.events, scope: 'Actual method call order and fresh-snapshot seam; no real lock scheduling or reversal accounting asserted' };
  });
  for (const option of ['changedIdentity', 'disappeared']) await group('PAY-09', `current refund fails closed for ${option} after checkout`, 'CURRENT_REFUND_ORCHESTRATION_L', async () => {
    const h = refundHarness(false, { [option]: true }); let r, rejected = false; try { r = await h.actual.processSingleRefundUnderLock(h.params); } catch { rejected = true; }
    assert(rejected || r?.success === false, 'identity drift/missing row must fail closed'); assert(!h.events.some(x => x.kind === 'canonical-replay-check') && h.writes === 0, 'no financial operation after identity failure'); return { rejected, status: r?.status || null, events: h.events };
  });
}

assert(globalClientAccesses === 0, 'no global Prisma client accessed');
const report = { kind: 'P1_PAYMENT_CLOSED_VM_SOURCE_ORCHESTRATION_ONLY', generatedAt: new Date().toISOString(), mode: baselineOnly ? 'BASELINE_ONLY' : 'BASELINE_AND_CURRENT_DORMANT',
  sourceHashes: Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, digest(bytes(p))])), baselineHashes: Object.fromEntries(['legacy-finalizer', 'coordinator', 'refund', 'tax'].map(k => [k, digest(baseline(k))])),
  resultCounts: { PASS: results.filter(r => r.status === 'PASS').length, FAIL: results.filter(r => r.status === 'FAIL').length }, assertions: checks, cases: results,
  databaseConnections: 0, providerCalls: 0, environmentValuesRead: false, globalPrismaAccesses: globalClientAccesses,
  limits: ['All results L only; explicit in-memory database/transaction/domain doubles', 'Baseline defect proofs do not prove PostgreSQL rollback, locks, concurrency or provider schedules', 'Original public facade/routes remain unchanged and do not activate the dormant durable engine', 'PAY03 source labels are actual service arguments, not execution of HTTP webhook aliases or verification route', 'PAY07 baseline refund is a controlled dependency-seam state change, not the actual refund service', 'PAY08 current case tests actual refund method lock/reload/replay order, not real reversal accounting', 'Real PG/provider/recovery/cutover/legacy adoption/fee revision compatibility remain separately gated'] };
console.log(JSON.stringify(report, null, 2));
const outputAt = process.argv.indexOf('--output');
if (outputAt !== -1) {
  const name = process.argv[outputAt + 1];
  if (!name || !/^[A-Za-z0-9._-]+\.json$/.test(name)) throw new Error('OUTPUT_MUST_BE_NEW_EVIDENCE_JSON_BASENAME');
  fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
if (report.resultCounts.FAIL) process.exitCode = 1;
