// Actual live payment financial-service chain, closed imports, synthetic DB only.
// No dotenv, ordinary Prisma initialization, provider, environment values or HTTP.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'qa-audit-reports/20261104-p1-payment-remediation/atomic-writer-20261104/evidence');
const SOURCES = {
  payment: 'src/lib/payment/paymentFinalizationService.ts', ledger: 'src/lib/accounting/ledgerService.ts',
  referral: 'src/lib/referral/referralService.ts', partner: 'src/lib/accounting/partnerService.ts',
  tax: 'src/lib/accounting/taxService.ts', refund: 'src/lib/payment/refundService.ts',
  money: 'src/lib/accounting/money.ts', rewards: 'src/lib/referral/rewardCalculator.ts',
  config: 'src/lib/referral/config.ts', notifications: 'src/lib/notifications.ts', audit: 'src/lib/accounting/partnerAuditService.ts',
};
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const copy = value => structuredClone(value);
const results = [];
let checks = 0;
const check = (condition, message) => { checks++; if (!condition) throw new Error(message); };
const unavailable = () => { throw new Error('UNUSED_IMPORT_OR_EXTERNAL_OPERATION_ATTEMPTED'); };
class KnownError extends Error { constructor(message, info = {}) { super(message); Object.assign(this, info); } }

function initialState({ noReferral = false, noPartner = false, noTax = false, amount = 9900 } = {}) {
  const tables = Object.fromEntries(['transaction', 'financialLedgerEntry', 'referralReward', 'partnerCommission', 'taxRecord', 'referralAuditLog', 'accountingAuditLog', 'notification', 'partnerPayout', 'referralPayout', 'institutionalVoucherCode'].map(k => [k, []]));
  return { ...tables,
    user: [{ id: 'atomic_customer', name: 'Synthetic Customer', email: 'customer@example.invalid', isPaid: false, paidUntil: null, createdAt: new Date('2025-01-01T00:00:00Z') }, { id: 'atomic_inviter', name: 'Synthetic Inviter', email: 'inviter@example.invalid', isBanned: false }],
    referral: noReferral ? [] : [{ id: 'atomic_referral', referredUserId: 'atomic_customer', inviterId: 'atomic_inviter', status: 'PENDING_PREMIUM', qualifyingPaymentId: null, rewardAmount: 0 }],
    referralProgramSetting: [
      ['REFERRAL_PROGRAM_ENABLED', 'true'], ['REFERRAL_REWARD_TYPE', 'PERCENTAGE'], ['REFERRAL_REWARD_PERCENTAGE', '20'], ['REFERRAL_FIXED_REWARD_AMOUNT_CENTAVOS', '5000'], ['REFERRAL_HOLDING_PERIOD_DAYS', '7'],
    ].map(([key, value]) => ({ key, value })),
    partner: [{ id: 'atomic_partner', code: 'SYNTHETIC', slug: 'synthetic', name: 'Synthetic Partner', status: 'ACTIVE', commissionModel: 'PERCENTAGE_OF_CUSTOMER_PAYMENT', commissionRate: 10, fixedCommissionCentavos: 500, holdingPeriodDays: 7, contactEmail: 'partner@example.invalid' }],
    partnerAttribution: noPartner ? [] : [{ id: 'atomic_attribution', referredUserId: 'atomic_customer', partnerId: 'atomic_partner', campaignSource: 'synthetic', isLocked: true }],
    taxConfiguration: noTax ? [] : [{ id: 'atomic_tax_pct', name: 'Synthetic percentage', rate: 12, fixedAmountCentavos: 0, calculationBasis: 'CUSTOMER_PAYMENT', status: 'ACTIVE', effectiveDate: new Date('2025-01-01T00:00:00Z'), expirationDate: null }, { id: 'atomic_tax_fixed', name: 'Synthetic fixed', rate: 0, fixedAmountCentavos: 50, calculationBasis: 'GROSS_SALE', status: 'ACTIVE', effectiveDate: new Date('2025-01-01T00:00:00Z'), expirationDate: null }],
    pricingPlan: [{ planType: '1_MONTH', price: amount / 100 }],
  };
}
function matches(row, where = {}) {
  return Object.entries(where).every(([key, expected]) => {
    if (expected === undefined) return true;
    if (key === 'OR') return expected.some(item => matches(row, item));
    if (key === 'AND') return (Array.isArray(expected) ? expected : [expected]).every(item => matches(row, item));
    if (key === 'NOT') return !matches(row, expected);
    const actual = row[key];
    if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
      return Object.entries(expected).every(([op, value]) => {
        if (op === 'mode') return true;
        if (op === 'in') return value.includes(actual);
        if (op === 'notIn') return !value.includes(actual);
        if (op === 'not') return actual !== value;
        if (op === 'lte') return actual <= value;
        if (op === 'gte') return actual >= value;
        if (op === 'lt') return actual < value;
        if (op === 'gt') return actual > value;
        if (op === 'startsWith') return typeof actual === 'string' && actual.startsWith(value);
        if (op === 'equals') return expected.mode === 'insensitive' ? String(actual).toLowerCase() === String(value).toLowerCase() : actual === value;
        throw new Error('UNSUPPORTED_SYNTHETIC_FILTER:' + op);
      });
    }
    return actual instanceof Date && expected instanceof Date ? actual.getTime() === expected.getTime() : actual === expected;
  });
}

function harness(options = {}) {
  let state = initialState(options), serial = 0, depth = 0, transactionCount = 0, activeScope = null;
  let fault = options.fault ? { ...options.fault } : null, faultSeen = 0, faultHits = 0, postAbortCalls = 0, globalInsideTransaction = 0;
  const calls = [], emails = [], logs = [], transactionEvents = [];
  const initial = copy(state);
  const related = (model, row, key) => {
    if (model === 'referral' && key === 'inviter') return ['user', state.user.filter(u => u.id === row.inviterId), false];
    if (model === 'referral' && key === 'reward') return ['referralReward', state.referralReward.filter(r => r.referralId === row.id), false];
    if (model === 'partnerAttribution' && key === 'partner') return ['partner', state.partner.filter(p => p.id === row.partnerId), false];
    if (model === 'transaction' && key === 'user') return ['user', state.user.filter(u => u.id === row.userId), false];
    if (model === 'transaction' && key === 'referralReward') return ['referralReward', state.referralReward.filter(r => r.transactionId === row.id), false];
    if (model === 'transaction' && key === 'partnerCommission') return ['partnerCommission', state.partnerCommission.filter(r => r.transactionId === row.id), false];
    if (model === 'partnerCommission' && key === 'partner') return ['partner', state.partner.filter(p => p.id === row.partnerId), false];
    return null;
  };
  const project = (model, row, args = {}) => {
    if (!row) return null;
    const out = args.select ? {} : copy(row);
    for (const [key, selection] of Object.entries(args.select || args.include || {})) {
      if (!selection) continue;
      const rel = related(model, row, key);
      if (rel) out[key] = rel[2] ? rel[1].map(r => project(rel[0], r, selection === true ? {} : selection)) : project(rel[0], rel[1][0], selection === true ? {} : selection);
      else out[key] = copy(row[key]);
    }
    return out;
  };
  function mutate(row, data) { for (const [key, value] of Object.entries(data)) { if (value === undefined) continue; row[key] = value && typeof value === 'object' && 'increment' in value ? (row[key] || 0) + value.increment : copy(value); } }
  function unique(model, row) {
    const fields = model === 'transaction' ? ['checkoutSessionId'] : model === 'referralReward' ? ['transactionId', 'referralId'] : model === 'partnerCommission' ? ['transactionId'] : [];
    for (const field of fields) if (row[field] != null && state[model].some(r => r[field] === row[field])) throw new KnownError('synthetic unique violation', { code: 'P2002', meta: { target: [field] } });
  }
  function client(inTransaction, scope = { aborted: false }) {
    const call = async (model, operation, args = {}) => {
      if (scope.aborted) { postAbortCalls++; throw new Error('ABORTED_TRANSACTION_CLIENT_REUSED'); }
      if (!inTransaction && depth > 0) { globalInsideTransaction++; if (!options.baseline) throw new Error('GLOBAL_CLIENT_USED_INSIDE_ATOMIC_TRANSACTION'); }
      const event = { model, operation, transactionDepth: depth, inTransaction, args: copy(args) };
      calls.push(event);
      await options.beforeCall?.(event, { get state() { return state; } });
      const faultMatch = fault && fault.model === model && fault.operation === operation && (!fault.transactionType || args.data?.[0]?.transactionType === fault.transactionType);
      if (faultMatch) faultSeen++;
      const shouldFault = faultMatch && faultSeen === (fault.nth || 1);
      const fail = () => { faultHits++; const abort = fault.abort !== false; fault = null; if (abort && inTransaction) scope.aborted = true; throw new KnownError('SYNTHETIC_REQUIRED_FINANCIAL_FAILURE', { code: 'P2010', meta: { code: '22012' } }); };
      if (shouldFault && !fault.after) fail();
      const rows = state[model] || (state[model] = []);
      let result;
      if (['findUnique', 'findFirst'].includes(operation)) result = project(model, rows.find(r => matches(r, args.where)), args);
      else if (operation === 'findMany') {
        let selected = rows.filter(r => matches(r, args.where));
        if (args.orderBy) { const order = Array.isArray(args.orderBy) ? args.orderBy[0] : args.orderBy; const [key, direction] = Object.entries(order)[0]; selected = [...selected].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === 'desc' ? -1 : 1)); }
        result = selected.slice(0, args.take || selected.length).map(r => project(model, r, args));
      } else if (operation === 'count') result = rows.filter(r => matches(r, args.where)).length;
      else if (operation === 'aggregate') { const selected = rows.filter(r => matches(r, args.where)); result = { _sum: Object.fromEntries(Object.keys(args._sum || {}).map(k => [k, selected.reduce((n, r) => n + (r[k] || 0), 0)])) }; }
      else if (['create', 'createManyAndReturn', 'createMany'].includes(operation)) {
        const created = (Array.isArray(args.data) ? args.data : [args.data]).map(data => { const row = { id: `${model}_synthetic_${++serial}`, createdAt: new Date(), updatedAt: new Date(), ...copy(data) }; unique(model, row); rows.push(row); return row; });
        result = operation === 'create' ? project(model, created[0], args) : operation === 'createMany' ? { count: created.length } : copy(created);
      } else if (operation === 'upsert') {
        let found = rows.find(r => matches(r, args.where));
        if (found) mutate(found, args.update); else { found = { id: `${model}_synthetic_${++serial}`, createdAt: new Date(), updatedAt: new Date(), ...copy(args.create) }; unique(model, found); rows.push(found); }
        result = project(model, found, args);
      } else if (operation === 'update' || operation === 'updateMany') {
        const found = rows.filter(r => matches(r, args.where));
        if (operation === 'update' && found.length !== 1) throw new Error('SYNTHETIC_UPDATE_ROW_MISSING');
        found.forEach(r => mutate(r, args.data)); result = operation === 'update' ? project(model, found[0], args) : { count: found.length };
      } else throw new Error('UNSUPPORTED_SYNTHETIC_OPERATION:' + model + '.' + operation);
      if (shouldFault && fault?.after) fail();
      return result;
    };
    const base = {
      $queryRaw: async (_strings, ...values) => { if (scope.aborted) { postAbortCalls++; throw new Error('ABORTED_TRANSACTION_CLIENT_REUSED'); } calls.push({ model: '$raw', operation: 'lock', values: copy(values), inTransaction, transactionDepth: depth }); return [{ lock_result: null }]; },
      $executeRaw: async () => 0,
      $transaction: async operation => {
        if (inTransaction || depth) throw new Error('NESTED_OR_GLOBAL_TRANSACTION_INSIDE_FINANCIAL_TRANSACTION');
        if (typeof operation !== 'function') throw new Error('ARRAY_TRANSACTION_NOT_EXPECTED_IN_PAYMENT_PATH');
        const before = copy(state); const currentScope = { aborted: false }; const tx = client(true, currentScope);
        depth++; transactionCount++; activeScope = currentScope; transactionEvents.push('BEGIN');
        try { const result = await operation(tx); if (currentScope.aborted) throw new Error('ABORTED_TRANSACTION_RETURNED_SUCCESS'); transactionEvents.push('COMMIT'); return result; }
        catch (error) { state = before; transactionEvents.push('ROLLBACK'); throw error; }
        finally { depth--; activeScope = null; }
      },
    };
    return new Proxy(base, { get(target, model) { if (Object.hasOwn(target, model)) return target[model]; if (typeof model !== 'string' || model.startsWith('$')) throw new Error('UNEXPECTED_DATABASE_CLIENT_PROPERTY'); return new Proxy({}, { get(_d, operation) { return args => call(model, operation, args); } }); } });
  }
  const db = client(false);
  const cache = new Map();
  const realm = vm.createContext({ console: { log: () => {}, warn: () => {}, error: (...items) => logs.push(typeof items[0] === 'string' ? items[0].split(':')[0].slice(0, 90) : 'ERROR') }, Date, Map, Set, Error });
  function source(key) {
    if (!options.baseline || !['payment', 'ledger', 'referral', 'partner', 'tax'].includes(key)) return read(SOURCES[key]);
    return fs.readFileSync(path.join(OUT, 'baseline-' + path.basename(SOURCES[key]) + '.txt'), 'utf8');
  }
  function load(key) {
    if (cache.has(key)) return cache.get(key);
    let text = source(key);
    if (key === 'config') {
      const ast = ts.createSourceFile('config.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      text = ast.statements.filter(s => ts.isVariableStatement(s) && s.declarationList.declarations.some(d => ['REFERRAL_SETTING_KEYS', 'DEFAULT_REFERRAL_CONFIG'].includes(d.name.text))).map(s => s.getText(ast)).join('\n');
    }
    const loadedModule = { exports: {} }; cache.set(key, loadedModule.exports);
    const require = name => {
      const mapping = {
        '@/lib/accounting/ledgerService': 'ledger', './ledgerService': 'ledger', '@/lib/referral/referralService': 'referral', '@/lib/accounting/partnerService': 'partner', '@/lib/accounting/taxService': 'tax',
        './money': 'money', './rewardCalculator': 'rewards', './config': 'config', '@/lib/notifications': 'notifications', './partnerAuditService': 'audit', '@/lib/accounting/partnerAuditService': 'audit',
      };
      if (mapping[name]) return load(mapping[name]);
      if (name === '@/lib/prisma') return { prisma: db };
      if (name === 'crypto' || name === 'node:crypto') return crypto;
      if (name === '@prisma/client') return { Prisma: { PrismaClientKnownRequestError: KnownError } };
      if (name === 'bcryptjs') return { hash: unavailable, compare: unavailable };
      if (name === '@/lib/email') return { sendPartnerCommissionAlertEmail: async () => { emails.push({ transactionDepth: depth }); if (options.notificationFailure) throw new Error('SYNTHETIC_DELIVERY_FAILURE'); }, sendPartnerSetupEmail: unavailable };
      if (name === '@/lib/crypto/encryption') return { encrypt: unavailable, decrypt: unavailable };
      if (name === '@/lib/config/site') return { siteConfig: {}, getSiteUrl: () => 'https://synthetic.example.invalid' };
      if (name === './codeGenerator') return { generateReferralCode: unavailable, isValidReferralCodeFormat: unavailable, normalizeReferralCode: unavailable };
      if (name === './fraudEngine') return { evaluateReferralFraud: unavailable };
      if (name.endsWith('idempotencyService')) return { IdempotencyService: { execute: unavailable }, IdempotencyDomainError: KnownError };
      if (name === '@/lib/payment/refundHistorySafety') return { isExactPayMongoPaymentIdListRejection: unavailable };
      throw new Error('IMPORT_NOT_ALLOWLISTED:' + name);
    };
    const code = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const wrapper = new vm.Script(`(function(module,exports,require){${code}\n})`, { filename: `ACTUAL_FINANCIAL_SOURCE/${key}` }).runInContext(realm, { timeout: 10000 });
    wrapper(loadedModule, loadedModule.exports, require); cache.set(key, loadedModule.exports); return loadedModule.exports;
  }
  const payment = load('payment').PaymentFinalizationService;
  const params = { userId: 'atomic_customer', checkoutSessionId: 'cs_atomic_synthetic', planType: '1_MONTH', purchaseAmountCentavos: options.amount || 9900, expectedAmountCentavos: options.amount || 9900, providerCurrency: 'PHP', expectedCurrency: 'PHP', source: 'WEBHOOK', feeAmountCentavos: 100 };
  return { payment, params, load, calls, emails, logs, transactionEvents, initial, get state() { return state; }, get transactionCount() { return transactionCount; }, get faultHits() { return faultHits; }, get postAbortCalls() { return postAbortCalls; }, get globalInsideTransaction() { return globalInsideTransaction; }, get activeTransaction() { return activeScope !== null; }, clearFault() { fault = null; } };
}

async function scenario(spec, name, category, operation) {
  const start = checks;
  try { const detail = await operation(); results.push({ spec, name, category, result: 'PASS', assertions: checks - start, detail }); }
  catch (error) { results.push({ spec, name, category, result: 'FAIL', assertions: checks - start, error: error instanceof Error ? error.message : 'REDACTED_ERROR' }); }
}
const pairRows = (h, type) => h.state.financialLedgerEntry.filter(r => r.transactionType === type);
const assertPair = (rows, amount, debit, credit) => { check(rows.length === 2, 'exactly two financial legs'); check(rows.some(r => r.entryType === 'DEBIT' && r.accountCategory === debit && r.amountCentavos === amount) && rows.some(r => r.entryType === 'CREDIT' && r.accountCategory === credit && r.amountCentavos === amount), 'independent exact amount/category balance'); };
function assertEmptyFinancial(h) {
  for (const key of ['transaction', 'financialLedgerEntry', 'referralReward', 'partnerCommission', 'taxRecord', 'referralAuditLog', 'accountingAuditLog', 'notification']) check(h.state[key].length === 0, 'rollback leaves no new ' + key);
  check(h.state.user[0].isPaid === false && h.state.user[0].paidUntil === null, 'rollback leaves entitlement unchanged');
  check(h.state.referral[0]?.qualifyingPaymentId == null && h.emails.length === 0, 'rollback leaves referral mirror and delivery unchanged');
}
function assertComplete(h, amount = h.params.purchaseAmountCentavos) {
  check(h.state.transaction.length === 1 && h.state.transaction[0].status === 'PAID', 'one paid transaction');
  check(h.state.user[0].isPaid && h.state.user[0].paidUntil instanceof Date, 'one customer subscription grant');
  assertPair(pairRows(h, 'PAYMENT_RECEIVED'), amount, 'CASH_PAYMONGO', 'REVENUE_PREMIUM');
  assertPair(pairRows(h, 'PAYMONGO_FEE'), 100, 'EXPENSE_PAYMENT_FEE', 'CASH_PAYMONGO');
  check(h.state.referralReward.length === 1 && h.state.referralReward[0].rewardAmountCentavos === Math.round(amount * .2), 'actual referral calculation and singular reward');
  check(h.state.referral[0].status === 'REWARD_PENDING' && h.state.referralAuditLog.length === 1, 'referral mirror and audit committed');
  check(h.state.partnerCommission.length === 1 && h.state.partnerCommission[0].commissionAmountCentavos === Math.round(amount * .1), 'actual partner calculation and singular commission');
  assertPair(pairRows(h, 'PARTNER_COMMISSION'), Math.round(amount * .1), 'EXPENSE_PARTNER', 'LIABILITY_PARTNER_PAYABLE');
  check(h.state.taxRecord.length === 2, 'both actual applicable tax records');
  for (const tax of h.state.taxRecord) assertPair(pairRows(h, 'TAX_PROVISION').filter(r => r.sourceId === tax.id), tax.taxConfigId === 'atomic_tax_pct' ? Math.round(amount * .12) : 50, 'EXPENSE_TAX', 'LIABILITY_TAX_PAYABLE');
  check(pairRows(h, 'REFERRAL_COMMISSION').length === 0, 'approved referral accounting has no new liability posting');
}
function refundInput(h, amount = h.params.purchaseAmountCentavos) {
  return { transactionId: h.state.transaction[0].id, refund: { id: 'ref_atomic_synthetic', type: 'refund', attributes: { amount, currency: 'PHP', status: 'succeeded', payment_id: 'pay_atomic_synthetic' } }, payment: { id: 'pay_atomic_synthetic', type: 'payment', attributes: { amount: h.params.purchaseAmountCentavos, currency: 'PHP', status: 'paid' } } };
}

const financialFaults = [
  { label: 'payment-pair', spec: 'PAY-01', model: 'financialLedgerEntry', operation: 'createManyAndReturn', transactionType: 'PAYMENT_RECEIVED', after: true },
  { label: 'referral-mirror', spec: 'PAY-02', model: 'referral', operation: 'update', after: true },
  { label: 'referral-reward', spec: 'PAY-02', model: 'referralReward', operation: 'create', after: true },
  { label: 'referral-audit', spec: 'PAY-02', model: 'referralAuditLog', operation: 'create', after: true },
  { label: 'partner-commission', spec: 'PAY-02', model: 'partnerCommission', operation: 'create', after: true },
  { label: 'partner-pair', spec: 'PAY-02', model: 'financialLedgerEntry', operation: 'createManyAndReturn', transactionType: 'PARTNER_COMMISSION', after: true },
  { label: 'tax-record', spec: 'PAY-02', model: 'taxRecord', operation: 'create', after: true },
  { label: 'second-tax-pair', spec: 'PAY-02', model: 'financialLedgerEntry', operation: 'createManyAndReturn', transactionType: 'TAX_PROVISION', nth: 2, after: true },
];
for (const fault of financialFaults.filter(f => ['payment-pair', 'referral-audit', 'partner-pair', 'second-tax-pair'].includes(f.label))) await scenario(fault.spec, 'baseline actual financial chain loses ' + fault.label + ' then skips replay', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = harness({ baseline: true, fault: { ...fault, after: false } }); const first = await h.payment.finalizeVerifiedPayment(h.params);
  const withoutFee = () => JSON.stringify({ ...h.state, financialLedgerEntry: h.state.financialLedgerEntry.filter(r => r.transactionType !== 'PAYMONGO_FEE') });
  const before = withoutFee(); const again = await h.payment.finalizeVerifiedPayment({ ...h.params, source: 'VERIFY_POLL' });
  check(h.faultHits === 1 && first.success && again.success && again.alreadyFinalized, 'baseline acknowledges partially failed actual helper path');
  check(h.state.transaction[0]?.status === 'PAID' && h.state.user[0].isPaid, 'baseline PAID/grant committed'); check(withoutFee() === before, 'baseline replay does not repair non-fee financial results');
  check(fault.label === 'payment-pair' ? pairRows(h, 'PAYMENT_RECEIVED').length === 0 : fault.label === 'referral-audit' ? h.state.referralReward.length === 0 : fault.label === 'partner-pair' ? h.state.partnerCommission.length === 1 && pairRows(h, 'PARTNER_COMMISSION').length === 0 : h.state.taxRecord.length === 2 && pairRows(h, 'TAX_PROVISION').length === 2, 'selected actual financial result remains missing or orphaned');
  return { expectedSecurityInvariant: 'FAIL_REPRODUCED', actualFiveServices: true, preservedBaselineFeeRepair: 'Existing protected late-fee pair may be repaired; it is not evidence that missing payment or other effects recovered' };
});
await scenario('PAY-03', 'baseline actual public facade mixed-source replay skips missing payment', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  const h = harness({ baseline: true, fault: { ...financialFaults[0], after: false } }); const first = await h.payment.finalizeVerifiedPayment({ ...h.params, source: 'VERIFY_POLL' }); const second = await h.payment.finalizeVerifiedPayment(h.params);
  check(first.success && second.success && second.alreadyFinalized && first.transactionId === second.transactionId, 'baseline actual facade accepts both sources despite failed effect'); check(h.faultHits === 1 && pairRows(h, 'PAYMENT_RECEIVED').length === 0, 'baseline required financial result remains missing');
});
await scenario('PAY-07', 'baseline actual refund core commits before actual legacy accrual continues', 'BASELINE_DEFECT_REPRODUCED_L', async () => {
  let h, refunded = false;
  h = harness({ baseline: true, beforeCall: async event => {
    if (!refunded && event.model === 'referral' && event.operation === 'findUnique' && event.transactionDepth === 0) {
      refunded = true; const outcome = await h.load('refund').RefundService.processSingleRefundUnderLock(refundInput(h)); check(outcome.status === 'PROCESSED_FULL_REFUND', 'actual refund core ran before legacy accrual');
    }
  } });
  const result = await h.payment.finalizeVerifiedPayment(h.params);
  check(refunded && result.success && h.state.transaction[0].status === 'REFUNDED', 'legacy acknowledges after actual refund core'); check(h.state.referralReward.length === 1 && h.state.partnerCommission.length === 1 && h.state.taxRecord.length === 2, 'actual legacy helpers create late rewards commission and taxes');
  return { actualRefundCore: true, expectedSecurityInvariant: 'FAIL_REPRODUCED', scope: 'Deterministic sequential dependency boundary, not PostgreSQL concurrency' };
});
await scenario('PAY-08', 'baseline actual effects then actual refund preserves canonical replay', 'BASELINE_PRESERVATION_L', async () => {
  const h = harness({ baseline: true }); await h.payment.finalizeVerifiedPayment(h.params); const service = h.load('refund').RefundService; const first = await service.processSingleRefundUnderLock(refundInput(h)); const count = h.state.financialLedgerEntry.length; const second = await service.processSingleRefundUnderLock(refundInput(h));
  check(first.status === 'PROCESSED_FULL_REFUND' && second.status === 'ALREADY_PROCESSED', 'actual baseline refund/replay statuses'); check(h.state.financialLedgerEntry.length === count, 'actual refund replay adds no ledger rows');
});

if (!process.argv.includes('--baseline-only')) {
  await scenario('PAY-01/02', 'actual five-service successful atomic commit', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); const result = await h.payment.finalizeVerifiedPayment(h.params); check(result.success, 'success after required commit'); assertComplete(h);
    check(h.transactionCount === 1 && h.globalInsideTransaction === 0, 'one caller-owned financial transaction with no global-client escape');
    check(h.calls.filter(c => c.model === 'notification' && c.operation === 'create').every(c => c.transactionDepth === 0) && h.emails.every(c => c.transactionDepth === 0), 'user and partner delivery follows commit');
    return { actualFinancialExecutors: true, transactionCount: h.transactionCount };
  });
  for (const fault of financialFaults) await scenario(fault.spec, 'atomic rollback and clean retry at ' + fault.label, 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness({ fault }); let rejected = false; try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; }
    check(rejected && h.faultHits === 1, 'required financial fault propagates'); assertEmptyFinancial(h); check(h.postAbortCalls === 0, 'no SQL through modeled aborted client');
    await h.payment.finalizeVerifiedPayment(h.params); assertComplete(h); check(h.transactionCount === 2, 'retry starts one fresh financial transaction'); return { modeledRollback: true, actualFinancialExecutors: true };
  });
  for (const fault of [{ model: 'referralProgramSetting', operation: 'findMany' }, { model: 'taxConfiguration', operation: 'findMany' }, { model: 'partnerAttribution', operation: 'findUnique' }]) await scenario('PAY-02/19', 'configuration/read failure ' + fault.model + ' aborts', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness({ fault }); let rejected = false; try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; }
    check(rejected && h.faultHits === 1, 'required financial read cannot fall back to silent no-op'); assertEmptyFinancial(h); check(h.postAbortCalls === 0, 'configuration error does not reuse aborted transaction');
  });
  for (const domain of ['partner', 'referral']) await scenario('PAY-02/07', 'late ' + domain + ' attribution after identity locking fails closed', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const model = domain === 'partner' ? 'partnerAttribution' : 'referral';
    const identityKey = domain === 'partner' ? 'partnerId' : 'inviterId';
    let identityReads = 0, injected = false;
    const h = harness({ noPartner: domain === 'partner', noReferral: domain === 'referral', beforeCall: async (event, store) => {
      if (event.model !== model || event.operation !== 'findUnique') return;
      if (event.args.select?.[identityKey]) identityReads++;
      if (!injected && event.args.include) {
        check(identityReads >= 2, 'late creation follows initial and final locked identity reads');
        store.state[model].push(copy(initialState()[model][0])); injected = true;
      }
    } });
    let rejected = false; try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; }
    check(injected && rejected, 'fresh helper identity cannot accrue under a missing domain lock');
    assertEmptyFinancial(h);
    check(!h.calls.some(c => c.model === '$raw' && c.values?.includes((domain === 'partner' ? 'partner-finance:atomic_partner' : 'referral-finance:atomic_inviter'))), 'missing identity did not pretend to acquire its financial lock');
    return { boundary: 'After final identity check, before actual qualification read', model: 'Injected modeled attribution is rolled back by clone model; independent external persistence requires the D companion' };
  });
  for (const invalid of [NaN, Infinity]) {
    for (const domain of ['referral-rate', 'referral-holding', 'partner-rate', 'partner-fixed', 'tax-rate', 'tax-fixed', 'legacy-price', 'legacy-discount']) await scenario('PAY-02/19', 'required finite configuration ' + domain + ' rejects ' + String(invalid), 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
      const h = harness(); const params = { ...h.params };
      if (domain === 'referral-rate') h.state.referralProgramSetting.find(r => r.key === 'REFERRAL_REWARD_PERCENTAGE').value = String(invalid);
      if (domain === 'referral-holding') h.state.referralProgramSetting.find(r => r.key === 'REFERRAL_HOLDING_PERIOD_DAYS').value = String(invalid);
      if (domain === 'partner-rate') h.state.partner[0].commissionRate = invalid;
      if (domain === 'partner-fixed') { h.state.partner[0].commissionModel = 'FIXED_PER_PURCHASE'; h.state.partner[0].fixedCommissionCentavos = invalid; }
      if (domain === 'tax-rate') h.state.taxConfiguration[0].rate = invalid;
      if (domain === 'tax-fixed') h.state.taxConfiguration[1].fixedAmountCentavos = invalid;
      if (domain === 'legacy-price') { params.expectedAmountCentavos = undefined; h.state.pricingPlan[0].price = invalid; }
      if (domain === 'legacy-discount') { params.expectedAmountCentavos = undefined; params.partnerCode = 'SYNTHETIC'; h.state.partner[0].discountPercent = invalid; }
      let rejected = false; try { await h.payment.finalizeVerifiedPayment(params); } catch { rejected = true; }
      check(rejected, 'used financial configuration never silently substitutes a finite default'); assertEmptyFinancial(h);
    });
  }
  await scenario('PAY-18', 'fixed partner commission does not depend on unused malformed percentage', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); h.state.partner[0].commissionModel = 'FIXED_PER_PURCHASE'; h.state.partner[0].commissionRate = NaN;
    await h.payment.finalizeVerifiedPayment(h.params); check(h.state.partnerCommission[0].commissionAmountCentavos === 500, 'actual fixed policy retains valid amount despite unused percentage'); assertPair(pairRows(h, 'PARTNER_COMMISSION'), 500, 'EXPENSE_PARTNER', 'LIABILITY_PARTNER_PAYABLE');
  });
  await scenario('PAY-03', 'WEBHOOK then VERIFY_POLL replay grants and awards once', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); const first = await h.payment.finalizeVerifiedPayment(h.params); const before = copy(h.state); const second = await h.payment.finalizeVerifiedPayment({ ...h.params, source: 'VERIFY_POLL' });
    check(first.transactionId === second.transactionId && second.alreadyFinalized, 'public facade replay shares identity'); assertComplete(h); check(h.state.user[0].paidUntil.getTime() === before.user[0].paidUntil.getTime(), 'no second subscription extension'); check(h.state.notification.length === before.notification.length && h.emails.length === 1, 'no duplicate notification on replay');
  });
  for (const amount of [8910, 8949, 8950, 9900]) await scenario('PAY-18', 'exact approved centavos ' + amount, 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => { const h = harness({ amount }); await h.payment.finalizeVerifiedPayment(h.params); assertComplete(h, amount); check(h.state.transaction[0].grossAmountCentavos === amount && h.state.transaction[0].amount === Math.round(amount / 100), 'canonical cents and legacy projection preserved'); });
  for (const amount of [0, -1, .5, NaN, Infinity, 2147483648]) await scenario('PAY-19', 'invalid amount rejected before financial writes ' + String(amount), 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); let rejected = false; try { await h.payment.finalizeVerifiedPayment({ ...h.params, purchaseAmountCentavos: amount, expectedAmountCentavos: amount }); } catch { rejected = true; } check(rejected, 'invalid exact payment amount fails closed'); assertEmptyFinancial(h);
  });
  await scenario('PAY-19', 'checkout owner conflict never grants or accrues', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); h.state.transaction.push({ id: 'transaction_other_owner', checkoutSessionId: h.params.checkoutSessionId, userId: 'unrelated_owner', status: 'PAID', amount: 99, grossAmountCentavos: 9900 }); let rejected = false;
    try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; } check(rejected && !h.state.user[0].isPaid && h.state.financialLedgerEntry.length === 0, 'owner conflict unchanged no financial activity');
  });
  await scenario('PAY-20', 'historical PAID without complete financial proof stays untouched', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); h.state.transaction.push({ id: 'transaction_historical', checkoutSessionId: h.params.checkoutSessionId, userId: h.params.userId, status: 'PAID', amount: 99, grossAmountCentavos: 9900, feeAmountCentavos: 0, planType: '1_MONTH' }); const before = JSON.stringify(h.state);
    let rejected = false; try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; }
    check(rejected && JSON.stringify(h.state) === before, 'ambiguous historical payment must not auto-complete or repair');
  });
  for (const tamper of ['payment-half-pair', 'missing-referral-audit', 'reward-amount', 'commission-amount', 'tax-amount', 'missing-atomic-receipt']) await scenario('PAY-03/20', 'PAID receipt detects ' + tamper + ' without repair', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment(h.params);
    if (tamper === 'payment-half-pair') h.state.financialLedgerEntry.splice(h.state.financialLedgerEntry.findIndex(r => r.transactionType === 'PAYMENT_RECEIVED' && r.entryType === 'CREDIT'), 1);
    if (tamper === 'missing-referral-audit') h.state.referralAuditLog.length = 0;
    if (tamper === 'reward-amount') h.state.referralReward[0].rewardAmountCentavos++;
    if (tamper === 'commission-amount') h.state.partnerCommission[0].commissionAmountCentavos++;
    if (tamper === 'tax-amount') h.state.taxRecord[0].taxAmountCentavos++;
    if (tamper === 'missing-atomic-receipt') h.state.accountingAuditLog.splice(h.state.accountingAuditLog.findIndex(r => r.action === 'PAYMENT_ATOMIC_FINALIZATION_COMMITTED_V1'), 1);
    const before = JSON.stringify(h.state); let rejected = false;
    try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; }
    check(rejected && JSON.stringify(h.state) === before, 'historical or corrupt proof cannot be acknowledged or automatically repaired');
  });
  await scenario('PAY-26', 'actual no-attribution/no-tax outcome needs no invented financial effects', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness({ noReferral: true, noPartner: true, noTax: true }); const r = await h.payment.finalizeVerifiedPayment(h.params);
    check(r.success && h.state.referralReward.length === 0 && h.state.partnerCommission.length === 0 && h.state.taxRecord.length === 0, 'legitimate missing attribution/rules is successful without new obligations'); assertPair(pairRows(h, 'PAYMENT_RECEIVED'), 9900, 'CASH_PAYMONGO', 'REVENUE_PREMIUM');
    check(h.state.financialLedgerEntry.length === 4 && h.state.notification.length === 0 && h.emails.length === 0, 'only payment/fee pairs and no irrelevant notices');
  });
  await scenario('PAY-18/26', 'actual disabled referral mirror preserved without reward or liability', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); h.state.referralProgramSetting.find(r => r.key === 'REFERRAL_PROGRAM_ENABLED').value = 'false'; await h.payment.finalizeVerifiedPayment(h.params);
    check(h.state.referral[0].status === 'QUALIFIED' && h.state.referral[0].qualifyingPaymentId === h.state.transaction[0].id && h.state.referralReward.length === 0, 'disabled program preserves actual mirror semantics'); check(pairRows(h, 'REFERRAL_COMMISSION').length === 0, 'no extra referral liability');
  });
  for (const model of ['PERCENTAGE_OF_GROSS', 'PERCENTAGE_OF_CUSTOMER_PAYMENT', 'PERCENTAGE_OF_NET_AFTER_CONFIGURED_DEDUCTIONS', 'FIXED_PER_PURCHASE', 'FIXED_PER_REFERRAL', 'CUSTOM_RULE']) await scenario('PAY-18', 'actual legacy commission calculation policy ' + model, 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); h.state.partner[0].commissionModel = model; await h.payment.finalizeVerifiedPayment(h.params); const expected = model.startsWith('FIXED_') ? 500 : 990;
    check(h.state.partnerCommission[0].commissionAmountCentavos === expected && h.state.partnerCommission[0].commissionModel === model, 'actual current fallback/fixed/percentage policy preserved'); assertPair(pairRows(h, 'PARTNER_COMMISSION'), expected, 'EXPENSE_PARTNER', 'LIABILITY_PARTNER_PAYABLE');
  });
  for (const field of ['planType', 'purchaseAmountCentavos']) await scenario('PAY-19', 'PAID immutable identity conflict ' + field, 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment(h.params); const before = JSON.stringify(h.state); let rejected = false;
    try { await h.payment.finalizeVerifiedPayment({ ...h.params, ...(field === 'planType' ? { planType: '6_MONTHS' } : { purchaseAmountCentavos: 9901, expectedAmountCentavos: 9901 }) }); } catch { rejected = true; }
    check(rejected && JSON.stringify(h.state) === before, 'existing PAID cannot accept changed verified plan or amount');
  });
  await scenario('PAY-14', 'known later fee adds one pair without regrant or other effects', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment({ ...h.params, feeAmountCentavos: 0 }); const paidUntil = h.state.user[0].paidUntil.getTime(); await h.payment.finalizeVerifiedPayment(h.params); await h.payment.finalizeVerifiedPayment(h.params);
    assertPair(pairRows(h, 'PAYMONGO_FEE'), 100, 'EXPENSE_PAYMENT_FEE', 'CASH_PAYMONGO'); check(h.state.user[0].paidUntil.getTime() === paidUntil && h.state.referralReward.length === 1 && h.state.partnerCommission.length === 1 && h.state.taxRecord.length === 2, 'fee repair never regrants or repeats other finance');
  });
  await scenario('PAY-07', 'canonical partial refund evidence retaining PAID blocks finalization', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment(h.params); h.state.financialLedgerEntry.push({ id: 'canonical_partial_refund', transactionId: h.state.transaction[0].id, transactionType: 'REFUND_REVERSAL', sourceEntity: 'Refund', sourceId: 'ref_synthetic', accountCategory: 'REVENUE_PREMIUM', entryType: 'DEBIT', amountCentavos: 1 }); const before = JSON.stringify(h.state); let rejected = false;
    try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; } check(rejected && JSON.stringify(h.state) === before, 'PAID cannot bypass authoritative reversal evidence');
  });
  await scenario('PAY-08', 'payment root checkout domain entitlement lock order', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment(h.params); const locks = h.calls.filter(c => c.model === '$raw').map(c => c.values[0]); const transactionId = h.state.transaction[0].id;
    check(locks[0] === transactionId && locks[1] === h.params.checkoutSessionId, 'root then checkout');
    const partner = locks.indexOf('partner-finance:atomic_partner'), referral = locks.indexOf('referral-finance:atomic_inviter'), user = locks.indexOf('user-entitlement:atomic_customer');
    check(partner > 1 && referral > partner && user > referral, 'partner then referral then entitlement'); return { lockClasses: ['transaction-root', 'checkout', 'partner-finance', 'referral-finance', 'user-entitlement'], scope: 'Observed calls only, not real lock waiting' };
  });
  await scenario('PAY-07/08', 'actual atomic effects then actual full refund and duplicate refund', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness(); await h.payment.finalizeVerifiedPayment(h.params); const service = h.load('refund').RefundService;
    const first = await service.processSingleRefundUnderLock(refundInput(h)); check(first.status === 'PROCESSED_FULL_REFUND', 'actual refund consumes committed financial effects');
    check(h.state.referralReward[0].status === 'REFUNDED' && h.state.partnerCommission[0].status === 'REVERSED', 'actual referral and commission reversal policies');
    check(h.state.accountingAuditLog.some(r => r.action === 'TAX_REFUND_MANUAL_RECONCILIATION_REQUIRED') && h.state.taxRecord.every(r => r.status === 'PROVISIONED'), 'manual tax obligation retained without invented automatic reversal');
    const before = JSON.stringify(h.state); const second = await service.processSingleRefundUnderLock(refundInput(h)); check(second.status === 'ALREADY_PROCESSED' && JSON.stringify(h.state) === before, 'duplicate refund does not add financial rows');
    let rejected = false; try { await h.payment.finalizeVerifiedPayment(h.params); } catch { rejected = true; } check(rejected && JSON.stringify(h.state) === before, 'paid replay after actual refund never resurrects entitlement or awards');
    return { actualRefundCore: true, actualFinancialExecutors: true, scope: 'Sequential actual method orchestration on modeled transactions, not PostgreSQL lock scheduling' };
  });
  await scenario('PAY-23', 'post-commit delivery failure cannot roll back or repeat finance', 'CURRENT_ACTUAL_FINANCIAL_CHAIN_L', async () => {
    const h = harness({ notificationFailure: true }); const first = await h.payment.finalizeVerifiedPayment(h.params); assertComplete(h); const before = h.state.financialLedgerEntry.length; const again = await h.payment.finalizeVerifiedPayment(h.params); check(first.success && again.success && h.state.financialLedgerEntry.length === before, 'delivery failure does not report failed finance or repeat it');
  });
}

const report = { kind: 'ATOMIC_LIVE_PAYMENT_ACTUAL_FINANCIAL_CHAIN_SYNTHETIC_DB', generatedAt: new Date().toISOString(), level: 'L_ONLY',
  sourceHashes: Object.fromEntries(Object.entries(SOURCES).map(([k, p]) => [k, sha(read(p))])),
  baselineSourceHashes: Object.fromEntries(['payment', 'ledger', 'referral', 'partner', 'tax'].map(k => [k, sha(fs.readFileSync(path.join(OUT, 'baseline-' + path.basename(SOURCES[k]) + '.txt'), 'utf8'))])),
  pass: results.filter(r => r.result === 'PASS').length, fail: results.filter(r => r.result === 'FAIL').length, assertions: checks, cases: results,
  actualFinancialServicesExecuted: ['PaymentFinalizationService', 'LedgerService', 'ReferralService', 'PartnerService', 'TaxService'],
  substitutes: ['In-memory Prisma delegate/transaction clone-rollback model', 'Counted external email sink', 'Unused unrelated import traps', 'Only pure financial config constants selected; env-driven UI flag not evaluated'],
  databaseConnections: 0, providerCalls: 0, environmentValuesRead: false,
  blocked: ['Actual PostgreSQL rollback/constraints/concurrency/lock waiting', 'Real independent SQL verification of refund calculations and simultaneous effect/refund schedule', 'Actual signed webhook/verify HTTP and provider status', 'Unknown COMMIT, provider-paid-before-commit recovery, production activation/release'],
};
const outputIndex = process.argv.indexOf('--output');
if (outputIndex !== -1) { const name = process.argv[outputIndex + 1]; if (!/^[A-Za-z0-9._-]+\.json$/.test(name || '')) throw new Error('NEW_EVIDENCE_JSON_BASENAME_REQUIRED'); fs.writeFileSync(path.join(OUT, name), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
console.log(JSON.stringify(report, null, 2));
if (report.fail) process.exitCode = 1;
