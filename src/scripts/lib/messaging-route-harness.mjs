"use strict";

// Trusted-source synthetic adapter. No application dependency or service is loaded.
// The VM limits imports but is not a security boundary for hostile code.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const ROUTE = path.join(ROOT, "src/app/api/social/messages/[conversationId]/route.ts");
const copy = (value) => value === undefined ? undefined : structuredClone(value);
const stamp = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
const compoundReceipt = "senderId_conversationId_sendKey";

function defaultFixture() {
  const users = ["A", "B", "C", "D", "E", "F", "G"].map((id) => ({
    id, name: "User " + id, email: id.toLowerCase() + "@example.invalid",
    role: id === "F" ? "ADMIN" : "USER", isPaid: false,
    lastActiveAt: stamp(0), studyProfile: { displayName: "Display " + id, avatar: null },
  }));
  const conversations = ["C1", "C2", "C3"].map((id) => ({ id, createdAt: stamp(0), updatedAt: stamp(0) }));
  const participants = [["C1", "A"], ["C1", "B"], ["C2", "C"], ["C2", "D"], ["C3", "A"], ["C3", "G"]]
    .map(([conversationId, userId], i) => ({ id: "P" + i, conversationId, userId, createdAt: stamp(0) }));
  const message = (id, conversationId, senderId, content, n) => ({
    id, conversationId, senderId, content, state: "SENT", replyToId: null, createdAt: stamp(n), updatedAt: stamp(n),
  });
  return {
    users, conversations, participants, receipts: [],
    messages: [message("T1", "C1", "A", "Synthetic own target", 1),
      message("T2", "C1", "B", "Synthetic peer target", 2),
      message("TF_CANARY_ID", "C2", "C", "FOREIGN_BODY_CANARY_004", 3),
      message("TF_SECOND", "C2", "D", "FOREIGN_SECOND_CANARY_004", 4),
      message("T3_CANARY_ID", "C3", "G", "DUAL_CONVERSATION_CANARY_004", 5)],
  };
}

function matches(row, where = {}) {
  if (!row) return false;
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (Array.isArray(condition) ? condition : [condition]).every((w) => matches(row, w));
    if (key === "OR") return condition.some((w) => matches(row, w));
    if (key === "NOT") return !(Array.isArray(condition) ? condition : [condition]).some((w) => matches(row, w));
    if (key === "conversationId_userId" || key === compoundReceipt) return matches(row, condition);
    const value = row[key];
    if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
      return Object.entries(condition).every(([operator, operand]) => {
        if (operator === "equals") return value === operand;
        if (operator === "not") return value !== operand;
        if (operator === "in") return operand.includes(value);
        if (operator === "notIn") return !operand.includes(value);
        if (operator === "lt") return value < operand;
        if (operator === "lte") return value <= operand;
        if (operator === "gt") return value > operand;
        if (operator === "gte") return value >= operand;
        throw new Error("Unsupported synthetic filter operator: " + operator);
      });
    }
    return value === condition;
  });
}

function ormFailure(code, meta, message) {
  return Object.assign(new Error(message), { code, meta });
}

function removeMessage(view, id) {
  view.messages = view.messages.filter((m) => m.id !== id);
  for (const row of view.messages) {
    if (row.replyToId === id) row.replyToId = null;
  }
  // No receipt -> message FK. Keep the original message ID so replay cannot create again.
}

function removeConversation(view, id) {
  for (const message of view.messages.filter((m) => m.conversationId === id)) removeMessage(view, message.id);
  view.conversations = view.conversations.filter((c) => c.id !== id);
  view.participants = view.participants.filter((p) => p.conversationId !== id);
  view.receipts = view.receipts.filter((r) => r.conversationId !== id);
}

function removeParticipant(view, conversationId, userId) {
  view.participants = view.participants.filter((row) => row.conversationId !== conversationId || row.userId !== userId);
}

function createHarness(options = {}) {
  const state = copy(options.fixture || defaultFixture());
  state.receipts ??= [];
  const calls = [];
  const retrievals = [];
  const notifications = [];
  const deliveredNotifications = [];
  const logs = [];
  const mutations = [];
  const hooks = options.hooks || {};
  const callCounts = new Map();
  const user = Object.hasOwn(options, "user") ? options.user : { id: "A", role: "USER" };
  let messageSerial = state.messages.reduce((n, row) => Math.max(n, Number(/^NEW_(\d+)$/.exec(row.id)?.[1] || 0)), 0);
  let receiptSerial = state.receipts.reduce((n, row) => Math.max(n, Number(/^RCP_(\d+)$/.exec(row.id)?.[1] || 0)), 0);
  let transactionSerial = 0;
  let queue = Promise.resolve();
  let authCalls = 0;
  let jsonReads = 0;
  let nowMs = options.nowMs ?? stamp(100).getTime();
  const limiter = Object.freeze({ syntheticLimiter: "MESSAGING_LIMITER" });
  const scope = options.conversationId || "C1";
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }

  function relation(view, model, row, key) {
    if (model === "directMessage" && key === "sender") return { model: "user", rows: [view.users.find((u) => u.id === row.senderId)], many: false };
    if (model === "directMessage" && key === "replyTo") return { model: "directMessage", rows: [view.messages.find((m) => m.id === row.replyToId)], many: false, quote: true };
    if (model === "conversation" && key === "participants") return { model: "directMessageParticipant", rows: view.participants.filter((r) => r.conversationId === row.id), many: true };
    if (model === "directMessageParticipant" && key === "user") return { model: "user", rows: [view.users.find((u) => u.id === row.userId)], many: false };
    if (model === "user" && key === "studyProfile") return { model: "studyProfile", rows: [row.studyProfile], many: false };
    return null;
  }

  function recordRead(row, args, origin, quote) {
    const selected = args.select;
    const content = !selected || selected.content === true;
    const sender = !selected || selected.senderId === true;
    if (content || sender) {
      const explicitlyScoped = args.where?.conversationId === scope ||
        (origin === "directMessage.create" && args.data?.conversationId === scope);
      const event = { origin, id: row.id, conversationId: row.conversationId,
        fields: [content && "content", sender && "senderId"].filter(Boolean), quote: !!quote,
        explicitlyScoped, foreign: row.conversationId !== scope };
      retrievals.push(event);
      if (options.trapUnscoped && !explicitlyScoped) throw new Error("SYNTHETIC_QUERY_SCOPE_TRAP");
    }
  }

  function project(view, model, row, args = {}, origin = "query", quote = false) {
    if (!row) return null;
    if (model === "directMessage") recordRead(row, args, origin, quote);
    const result = {};
    const scalarKeys = Object.keys(row).filter((key) => !relation(view, model, row, key));
    const keys = args.select ? Object.keys(args.select).filter((key) => args.select[key]) : scalarKeys;
    for (const key of keys) {
      const rel = relation(view, model, row, key);
      if (!rel) result[key] = copy(row[key]);
      else resolveRelation(key, rel, args.select[key]);
    }
    for (const [key, selection] of Object.entries(args.include || {})) {
      if (selection) {
        const rel = relation(view, model, row, key);
        if (!rel) throw new Error("Unsupported synthetic relation: " + model + "." + key);
        resolveRelation(key, rel, selection);
      }
    }
    return result;

    function resolveRelation(key, rel, selection) {
      const childArgs = selection === true ? {} : selection;
      const rows = rel.rows.filter(Boolean).filter((r) => matches(r, childArgs.where));
      const values = rows.map((r) => project(view, rel.model, r, childArgs, origin + "." + key, rel.quote));
      result[key] = rel.many ? values : values[0] || null;
    }
  }

  function controls(view, event) {
    // Explicit external events update both views so a transaction rollback cannot undo them.
    function outside(action, ...ids) {
      action(state, ...ids);
      if (view !== state) action(view, ...ids);
    }
    return { state: view, event, removeMessage: (...ids) => outside(removeMessage, ...ids),
      removeConversation: (...ids) => outside(removeConversation, ...ids),
      removeParticipant: (...ids) => outside(removeParticipant, ...ids) };
  }

  function fk(field) {
    return ormFailure("P2003", { modelName: "DirectMessage", field_name: "DirectMessage_" + field + "_fkey (index)" }, "Synthetic foreign key rejection");
  }

  async function query(view, journal, transactionId, model, operation, args = {}) {
    const identifier = model + "." + operation;
    const occurrence = (callCounts.get(identifier) || 0) + 1;
    callCounts.set(identifier, occurrence);
    const event = { kind: "orm", transactionId, model, operation, occurrence, args: copy(args) };
    calls.push(event);
    const scopeControls = controls(view, event);
    if (hooks.before) await hooks.before(scopeControls);
    let result;
    const tables = { directMessage: view.messages, conversation: view.conversations,
      directMessageParticipant: view.participants, directMessageSendReceipt: view.receipts, user: view.users };
    const table = tables[model];
    if (["findMany", "findFirst", "findUnique"].includes(operation)) {
      let rows = table.filter((row) => matches(row, args.where));
      if (args.orderBy) {
        const order = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
        rows.sort((a, b) => {
          for (const spec of order) for (const [key, direction] of Object.entries(spec)) {
            if (a[key] < b[key]) return direction === "desc" ? 1 : -1;
            if (a[key] > b[key]) return direction === "desc" ? -1 : 1;
          }
          return 0;
        });
      }
      if (args.skip) rows = rows.slice(args.skip);
      if (args.take !== undefined) rows = rows.slice(0, args.take);
      result = operation === "findMany" ? rows.map((r) => project(view, model, r, args, identifier))
        : project(view, model, rows[0], args, identifier);
    } else if (operation === "create" && model === "directMessage") {
      if (!view.conversations.some((c) => c.id === args.data.conversationId)) throw fk("conversationId");
      if (!view.users.some((u) => u.id === args.data.senderId)) throw fk("senderId");
      if (args.data.replyToId != null && !view.messages.some((m) => m.id === args.data.replyToId)) throw fk("replyToId");
      const row = { id: "NEW_" + ++messageSerial, replyToId: null,
        createdAt: new Date(nowMs), updatedAt: new Date(nowMs), ...copy(args.data) };
      table.push(row);
      journal.push({ model, operation, id: row.id, transactionId });
      result = project(view, model, row, args, identifier);
    } else if (operation === "create" && model === "directMessageSendReceipt") {
      const { senderId, conversationId, sendKey } = args.data;
      if (table.some((r) => matches(r, { senderId, conversationId, sendKey }))) {
        throw ormFailure("P2002", { modelName: "DirectMessageSendReceipt", target: ["senderId", "conversationId", "sendKey"] }, "Synthetic receipt uniqueness rejection");
      }
      if (!view.users.some((u) => u.id === senderId) || !view.conversations.some((c) => c.id === conversationId)) {
        throw ormFailure("P2003", { modelName: "DirectMessageSendReceipt" }, "Synthetic receipt foreign key rejection");
      }
      const row = { id: "RCP_" + ++receiptSerial, messageId: null, createdAt: new Date(nowMs), ...copy(args.data) };
      table.push(row);
      journal.push({ model, operation, id: row.id, transactionId });
      result = project(view, model, row, args, identifier);
    } else if (operation === "update" || operation === "updateMany") {
      const rows = table.filter((r) => matches(r, args.where));
      if (operation === "update" && !rows.length) throw ormFailure("P2025", {}, "Synthetic record missing");
      for (const row of rows) Object.assign(row, copy(args.data));
      journal.push({ model, operation, count: rows.length, transactionId });
      result = operation === "updateMany" ? { count: rows.length } : project(view, model, rows[0], args, identifier);
    } else if (operation === "delete") {
      const row = table.find((r) => matches(r, args.where));
      if (!row) throw ormFailure("P2025", {}, "Synthetic record missing");
      result = copy(row);
      if (model === "directMessage") removeMessage(view, row.id);
      else if (model === "conversation") removeConversation(view, row.id);
      else throw new Error("Unsupported synthetic delete: " + model);
      journal.push({ model, operation, id: row.id, transactionId });
    } else throw new Error("Unsupported synthetic operation: " + identifier);
    if (hooks.after) await hooks.after({ ...scopeControls, result });
    // An explicit fixture seam for an initial stale receipt read. The real
    // uniqueness check still observes the existing winner and rejects insert.
    if (options.forceInitialReceiptMiss && model === "directMessageSendReceipt" &&
        operation === "findUnique" && occurrence === 1) return null;
    return result;
  }

  function client(view, journal, transactionId = null) {
    const models = ["directMessage", "conversation", "directMessageParticipant", "directMessageSendReceipt"];
    const operations = ["findMany", "findFirst", "findUnique", "create", "update", "updateMany", "delete"];
    return Object.fromEntries(models.map((model) => [model,
      Object.fromEntries(operations.map((operation) => [operation,
        (args) => query(view, journal, transactionId, model, operation, args)]))]));
  }

  async function rawQuery(view, transactionId, template, values) {
    const sql = template.join("?").replace(/\s+/g, " ").trim();
    const event = { kind: "raw", transactionId, sql, values: copy(values) };
    calls.push(event);
    const scopeControls = controls(view, event);
    if (hooks.before) await hooks.before(scopeControls);
    let result;
    if (sql === 'SELECT "id", "updatedAt" FROM "Conversation" WHERE "id" = ? FOR NO KEY UPDATE' && values.length === 1) {
      const [id] = values;
      result = view.conversations.filter((row) => row.id === id).map(({ id: rowId, updatedAt }) => ({ id: rowId, updatedAt }));
    } else if (sql === 'SELECT "id" FROM "DirectMessageParticipant" WHERE "conversationId" = ? AND "userId" = ? FOR SHARE' && values.length === 2) {
      const [conversationId, userId] = values;
      result = view.participants.filter((row) => row.conversationId === conversationId && row.userId === userId).map(({ id }) => ({ id }));
    } else if (sql === 'SELECT "id", "content", "senderId" FROM "DirectMessage" WHERE "id" = ? AND "conversationId" = ? FOR SHARE' && values.length === 2) {
      const [id, conversationId] = values;
      result = view.messages.filter((row) => row.id === id && row.conversationId === conversationId)
        .map((row) => {
          recordRead(row, { where: { conversationId }, select: { id: true, content: true, senderId: true } }, "$queryRaw.replyTarget", true);
          return { id: row.id, content: row.content, senderId: row.senderId };
        });
    } else throw new Error("Unsupported synthetic SQL lock shape");
    if (hooks.after) await hooks.after({ ...scopeControls, result: copy(result) });
    return copy(result);
  }

  const prisma = client(state, mutations);
  prisma.$transaction = async (body, transactionOptions) => {
    const transactionId = ++transactionSerial;
    calls.push({ kind: "transaction", phase: "queued", transactionId, options: copy(transactionOptions) });
    const predecessor = queue;
    let release;
    queue = new Promise((resolve) => { release = resolve; });
    await predecessor;
    const view = copy(state);
    const journal = [];
    const tx = client(view, journal, transactionId);
    tx.$queryRaw = (template, ...values) => rawQuery(view, transactionId, template, values);
    let committed = false;
    async function transactionEvent(phase) {
      const event = { kind: "transaction", phase, transactionId };
      calls.push(event);
      if (hooks.transaction) await hooks.transaction(controls(committed ? state : view, event));
    }
    try {
      await transactionEvent("begin");
      const result = await body(tx);
      await transactionEvent("beforeCommit");
      Object.assign(state, view);
      mutations.push(...journal);
      committed = true;
      await transactionEvent("afterCommit");
      return result;
    } catch (error) {
      calls.push({ kind: "transaction", phase: committed ? "ackLost" : "rolledBack", transactionId });
      throw error;
    } finally {
      release();
    }
  };

  const response = (body, init = {}) => {
    if (options.responseFault?.(body, init)) throw new Error("Synthetic response preparation failure");
    return {
      status: init.status || 200, headers: init.headers || {}, body: JSON.parse(JSON.stringify(body)),
      json: async () => JSON.parse(JSON.stringify(body)),
    };
  };
  const allowed = new Map([
    ["next/server", { NextResponse: { json: response } }],
    ["@/lib/serverAuth", { getAuthenticatedUser: async () => { authCalls++; calls.push({ kind: "auth" }); return copy(user); } }],
    ["@/lib/prisma", { prisma }],
    ["node:crypto", { createHash: crypto.createHash }],
    ["@/lib/notifications", { createNotification: async (payload) => {
      calls.push({ kind: "notification" });
      notifications.push(copy(payload));
      if (options.notificationFailure === "throws") throw new Error("Synthetic notice failure");
      if (options.notificationFailure) {
        logs.push({ label: "[CREATE_NOTIFICATION_ERROR]", categories: ["SyntheticNotificationPersistenceFailure"] });
        return undefined;
      }
      const notice = { id: "SYNTHETIC_NOTIFICATION", ...copy(payload) };
      deliveredNotifications.push(notice);
      return notice;
    } }],
    ["@/lib/ratelimit", { MESSAGING_LIMITER: limiter,
      checkRateLimit: async (actualLimiter, key) => {
        calls.push({ kind: "rate", limiterIdentity: actualLimiter === limiter, key });
        return { success: !options.rateDenied, limit: 20, remaining: options.rateDenied ? 0 : 19, reset: 12345 };
      },
      createRateLimitResponse: (result, message) => response({ error: message }, { status: 429, headers: {
        "Retry-After": "60", "X-RateLimit-Limit": String(result.limit), "X-RateLimit-Remaining": String(result.remaining),
      } }),
    }],
  ]);
  const source = fs.readFileSync(ROUTE);
  const output = ts.transpileModule(source.toString("utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: ROUTE, reportDiagnostics: true,
  });
  if (output.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)) throw new Error("Route transpilation failed");
  const exports = {};
  const context = vm.createContext({ exports, module: { exports }, URL, Date: ClockDate,
    require: (name) => { if (!allowed.has(name)) throw new Error("Blocked route import: " + name); return allowed.get(name); },
    console: { error: (...args) => logs.push({ label: String(args[0]), categories: args.slice(1).map((v) => ({ name: v?.name || typeof v, message: v?.message || String(v), code: v?.code })) }) },
  }, { name: "GovStudyX synthetic messaging route", codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(output.outputText, context, { filename: ROUTE, timeout: 5000 });
  for (const method of ["GET", "POST", "DELETE"]) {
    if (typeof exports[method] !== "function") throw new Error("Missing actual route export " + method);
  }

  async function invoke(method, body = {}, args = {}) {
    const conversationId = args.conversationId || scope;
    const url = "https://synthetic.example.invalid/api/social/messages/" + encodeURIComponent(conversationId) +
      (args.messageId ? "?messageId=" + encodeURIComponent(args.messageId) : "");
    const request = { url, json: async () => {
      jsonReads++;
      calls.push({ kind: "json" });
      if (args.jsonError) throw new Error("Synthetic malformed JSON");
      return copy(body);
    } };
    const result = await exports[method](request, { params: Promise.resolve({ conversationId }) });
    if (args.dropResponse) throw new Error("Synthetic transport discarded committed response");
    return result;
  }

  return { state, calls, retrievals, notifications, deliveredNotifications, logs, mutations, invoke,
    removeMessage: (id) => removeMessage(state, id), removeConversation: (id) => removeConversation(state, id),
    removeParticipant: (conversationId, userId) => removeParticipant(state, conversationId, userId),
    setTime: (date) => { nowMs = new Date(date).getTime(); },
    sourceHash: crypto.createHash("sha256").update(source).digest("hex"),
    summary: () => ({ authCalls, jsonReads, messageCount: state.messages.length, receiptCount: state.receipts.length,
      mutations: copy(mutations), notifications: copy(notifications), deliveredNotifications: copy(deliveredNotifications),
      logs: copy(logs), calls: copy(calls), retrievals: copy(retrievals) }),
  };
}

export { createHarness, defaultFixture, matches, ROOT, ROUTE, stamp };
