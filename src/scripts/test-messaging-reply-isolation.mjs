"use strict";

// Run in an approved disposable tree: node src/scripts/test-messaging-reply-isolation.mjs --phase fixed --evidence-dir <approved-absolute-directory>
// No app module, environment file, network client, generated Prisma or auth module is loaded.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import cp from "node:child_process";
import { fileURLToPath } from "node:url";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { createHarness, defaultFixture, ROOT, stamp } from "./lib/messaging-route-harness.mjs";

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--phase" || !["baseline", "fixed"].includes(args[1]) ||
    args[2] !== "--evidence-dir" || !path.isAbsolute(args[3])) {
  throw new Error("Use --phase baseline|fixed --evidence-dir <approved absolute directory>");
}
const phase = args[1];
const destination = fs.realpathSync(args[3]);
const sourceRoot = fs.realpathSync(ROOT);
const relativeDestination = path.relative(sourceRoot, destination);
if (!fs.statSync(destination).isDirectory() || !relativeDestination ||
    (!path.isAbsolute(relativeDestination) && relativeDestination !== ".." && !relativeDestination.startsWith(".." + path.sep))) {
  throw new Error("Evidence directory must exist outside the scratch source tree");
}
const rows = [];
let active;
function check(condition, invariant) {
  active.assertions.push({ invariant, result: condition ? "PASS" : "FAIL" });
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const writes = (h) => h.mutations.filter((m) => m.operation !== "updateMany");
const reads = (h) => h.calls.filter((c) => c.kind === "orm" && c.model === "directMessage" && c.operation.startsWith("find"));
const validationReads = (h) => h.calls.filter((event) => isTargetLock(event) || isValidation(event));
const quoteReads = (h) => reads(h).filter((c) => c.args.select?.content);
function noEffects(h) {
  check(writes(h).length === 0, "Rejected operation has no create/activity/delete mutation");
  check(h.notifications.length === 0, "Rejected operation dispatches no notification");
}
function noForeign(h, response) {
  const publicAndLogs = JSON.stringify([response?.body, h.logs, h.notifications]);
  check(!["FOREIGN_BODY_CANARY_004", "FOREIGN_SECOND_CANARY_004", "TF_CANARY_ID", "TF_SECOND", "DUAL_CONVERSATION_CANARY_004", "T3_CANARY_ID"].some((s) => publicAndLogs.includes(s)), "Response, notification and log contain no foreign canary or identifier");
  check(!h.retrievals.some((r) => r.foreign), "No foreign message content or sender was retrieved");
  check(!h.retrievals.some((r) => r.quote && !r.explicitlyScoped), "No unscoped eager quote relation was retrieved");
}
function generic400(response) {
  check(response.status === 400 && eq(response.body, { error: "Reply target unavailable", code: "SEND_REPLY_UNAVAILABLE" }), "Generic unavailable-target HTTP 400 contract");
}
function shape(message) {
  check(eq(Object.keys(message || {}).sort(), ["content", "createdAt", "id", "replyTo", "senderId", "senderName", "state"].sort()), "Exact compatible message response keys; no raw relation scalar");
  if (message?.replyTo) check(eq(Object.keys(message.replyTo).sort(), ["content", "id", "senderId"].sort()), "Explicit shallow quote DTO");
}
async function scenario(id, name, options, run) {
  active = { id, variant: name, level: "L", assertions: [], responses: [] };
  const h = createHarness(options);
  try { await run(h); } catch (error) { active.assertions.push({ invariant: `Unexpected harness/test exception: ${error.message}`, result: "FAIL" }); }
  active.sourceHash = h.sourceHash;
  active.evidence = h.summary();
  active.result = active.assertions.some((a) => a.result === "FAIL") ? "FAIL" : "PASS";
  rows.push(active);
}
async function invoke(h, method, body, args) {
  const result = await h.invoke(method, body, args);
  active.responses.push({ method, status: result.status, body: result.body, headerKeys: Object.keys(result.headers).sort() });
  return result;
}
const isMessage = (e, operation) => e.model === "directMessage" && e.operation === operation;
const isTargetLock = (e) => e.kind === "raw" && e.sql.includes('FROM "DirectMessage"');
const isValidation = (e) => e.model === "directMessage" && e.operation.startsWith("find") && e.args.select?.id && !e.args.select?.content;
const isQuote = (e) => e.model === "directMessage" && e.operation.startsWith("find") && e.args.select?.content;
const isReceipt = (e, operation) => e.model === "directMessageSendReceipt" && e.operation === operation;
const isActivity = (e) => e.model === "conversation" && e.operation === "update";
const isRecipientRead = (e) => e.model === "conversation" && e.operation === "findUnique" && e.args.include?.participants;
const committedMessages = (h) => h.state.messages.filter((row) => row.id.startsWith("NEW_"));
const activityWrites = (h) => h.mutations.filter(isActivity);
const KEY = "ab111111-1111-4111-8111-111111111111";
const OTHER_KEY = "22222222-2222-4222-8222-222222222222";
function status(result, expectedStatus, expectedCode) {
  check(result.status === expectedStatus && result.body.code === expectedCode, "Expected HTTP " + expectedStatus + " " + expectedCode);
}
function failure(code, meta, message = "Synthetic database fault") { const error = new Error(message); if (code) error.code = code; if (meta) error.meta = meta; return error; }

async function durableSendScenarios() {
  for (const [name, sendKey] of [
    ["null", null], ["number", 1], ["boolean", true], ["array", [KEY]], ["object", { key: KEY }],
    ["empty", ""], ["whitespace", " " + KEY], ["unbounded", "x".repeat(101)],
    ["wrong UUID version", "11111111-1111-1111-8111-111111111111"],
    ["wrong UUID variant", "11111111-1111-4111-1111-111111111111"],
  ]) await scenario("MSG-018", "malformed send identity " + name, {}, async (h) => {
    const result = await invoke(h, "POST", { content: "A message", sendKey });
    status(result, 400, "SEND_INVALID_REQUEST"); noEffects(h);
    check(!h.calls.some((event) => event.kind === "transaction"), "Invalid identity never reaches a transaction");
  });
  await scenario("MSG-018", "signed-in account mismatch", {}, async (h) => {
    const result = await invoke(h, "POST", { content: "Account-bound send", sendKey: KEY, expectedSenderId: "B" });
    status(result, 409, "SEND_ACCOUNT_CHANGED"); noEffects(h);
    check(!h.calls.some((event) => event.kind === "transaction"), "No receipt lookup or write after account mismatch");
  });
  await scenario("MSG-018", "malformed JSON response", {}, async (h) => {
    const result = await invoke(h, "POST", {}, { jsonError: true });
    status(result, 400, "SEND_INVALID_REQUEST"); noEffects(h);
  });
  for (const body of [null, ["not an object"], { content: "invalid\0text" }]) {
    await scenario("MSG-018", "invalid payload envelope or PostgreSQL text", {}, async (h) => {
      status(await invoke(h, "POST", body), 400, "SEND_INVALID_REQUEST"); noEffects(h);
    });
  }

  await scenario("MSG-019", "normalized same-key replay, conflicting intent and distinct identical sends", {}, async (h) => {
    const first = await invoke(h, "POST", { content: "  Repeat  ", replyToId: " T2 ", sendKey: KEY.toUpperCase() });
    check(first.status === 200, "First accepted keyed send succeeds"); shape(first.body.message);
    const completed = h.state.receipts[0];
    check(h.state.receipts.length === 1 && completed?.senderId === "A" && completed?.conversationId === "C1" &&
      completed?.sendKey === KEY && completed?.messageId === first.body.message?.id &&
      /^v1:[0-9a-f]{64}$/.test(completed?.fingerprint), "Single scoped receipt holds versioned fingerprint and accepted identity");
    check(!JSON.stringify(completed).includes("Repeat"), "Receipt does not store raw message content");
    const firstWriteCount = writes(h).length;
    const replay = await invoke(h, "POST", { content: "Repeat", replyToId: "T2", sendKey: KEY });
    check(replay.status === 200 && eq(first.body.message, replay.body.message), "Normalized same-key replay returns the canonical message");
    check(writes(h).length === firstWriteCount && h.notifications.length === 1, "Replay changes no receipt, message or activity and attempts no notice");
    for (const body of [{ content: "Changed text", replyToId: "T2" }, { content: "Repeat", replyToId: "T1" }]) {
      const conflict = await invoke(h, "POST", { ...body, sendKey: KEY });
      status(conflict, 409, "SEND_KEY_CONFLICT");
      check(eq(Object.keys(conflict.body).sort(), ["code", "error"]) && !JSON.stringify(conflict.body).includes(first.body.message?.id), "Conflict returns no original receipt or message fields");
    }
    check(writes(h).length === firstWriteCount && h.notifications.length === 1, "Conflicting payload leaves all send effects unchanged");
    const different = await invoke(h, "POST", { content: "Repeat", replyToId: "T2", sendKey: OTHER_KEY });
    check(different.status === 200 && different.body.message?.id !== first.body.message?.id &&
      committedMessages(h).length === 2 && h.state.receipts.length === 2 && activityWrites(h).length === 2 &&
      h.notifications.length === 2, "Equal intentional text under distinct keys creates distinct receipts, messages and notices");
  });
  await scenario("MSG-019", "omitted and normalized blank reply have the same intent", {}, async (h) => {
    const first = await invoke(h, "POST", { content: "Plain", sendKey: KEY });
    const second = await invoke(h, "POST", { content: "\tPlain\n", replyToId: "   ", sendKey: KEY });
    check(first.status === 200 && second.status === 200 && first.body.message?.id === second.body.message?.id &&
      committedMessages(h).length === 1 && h.state.receipts.length === 1, "Canonical normalization equates missing and blank reply");
  });

  await scenario("MSG-020", "two overlapping same-key callers in a deterministic transaction queue", {}, async (h) => {
    const body = { content: "Concurrent intent", sendKey: KEY };
    const [a, b] = await Promise.all([invoke(h, "POST", body), invoke(h, "POST", body)]);
    const firstCommit = h.calls.findIndex((event) => event.kind === "transaction" && event.phase === "afterCommit");
    const secondQueued = h.calls.findIndex((event) => event.kind === "transaction" && event.phase === "queued" && event.transactionId === 2);
    check(secondQueued !== -1 && secondQueued < firstCommit, "Second transaction request queued before first commit acknowledgement in the synthetic schedule");
    check(a.status === 200 && b.status === 200 && a.body.message?.id === b.body.message?.id, "Both callers converge on one canonical message");
    check(committedMessages(h).length === 1 && h.state.receipts.length === 1 &&
      activityWrites(h).length === 1 && h.notifications.length === 1, "One committed write set and one notification attempt");
    const locks = h.calls.filter((event) => event.kind === "raw" && event.transactionId === 1);
    check(locks.length === 2 && locks[0].sql.includes('FROM "Conversation"') && locks[1].sql.includes('FROM "DirectMessageParticipant"'), "Transaction locks parent and then membership before accepting");
  });

  for (const [name, phase, predicate] of [
    ["before message insert", "before", (event) => isMessage(event, "create")],
    ["after message insert", "after", (event) => isMessage(event, "create")],
    ["after activity update", "after", isActivity],
    ["after receipt completion", "after", (event) => isReceipt(event, "update")],
  ]) {
    let failOnce = true;
    await scenario("MSG-021", name, { hooks: { [phase]: ({ event }) => {
      if (failOnce && predicate(event)) { failOnce = false; throw failure("P1001"); }
    } } }, async (h) => {
      const body = { content: "Synthetic rollback", sendKey: KEY };
      const before = h.state.conversations[0].updatedAt.getTime();
      const rejected = await invoke(h, "POST", body);
      status(rejected, 503, "SEND_NOT_COMMITTED"); noForeign(h, rejected); noEffects(h);
      check(committedMessages(h).length === 0 && h.state.receipts.length === 0 && h.state.conversations[0].updatedAt.getTime() === before, "Rollback removes reservation, root, and activity effects");
      check(h.calls.some((event) => event.kind === "transaction" && event.phase === "rolledBack"), "Handler exited through a failed precommit transaction");
      const recovered = await invoke(h, "POST", body);
      check(recovered.status === 200 && committedMessages(h).length === 1 && h.state.receipts.length === 1 && h.notifications.length === 1, "Same key can create exactly once after definitive rollback");
    });
  }
  await scenario("MSG-021", "required acknowledgment cannot be prepared before commit", {
    responseFault: (body) => body.success === true && Boolean(body.message),
  }, async (h) => {
    const result = await invoke(h, "POST", { content: "Acknowledgment preparation fault", sendKey: KEY });
    status(result, 503, "SEND_NOT_COMMITTED"); noEffects(h);
    check(h.state.receipts.length === 0 && committedMessages(h).length === 0 &&
      h.state.conversations[0].updatedAt.getTime() === stamp(0).getTime(), "No successful write was committed before required DTO preparation completed");
  });
  await scenario("MSG-021", "receipt lookup outage cannot decide prior outcome", { hooks: { before: ({ event }) => {
    if (isReceipt(event, "findUnique")) throw failure("P1001");
  } } }, async (h) => {
    status(await invoke(h, "POST", { content: "Unknown prior state", sendKey: KEY }), 503, "SEND_OUTCOME_UNKNOWN");
    noEffects(h);
  });

  await scenario("MSG-022", "COMMIT acknowledgement lost after durable writes", { hooks: { transaction: ({ event }) => {
    if (event.transactionId === 1 && event.phase === "afterCommit") throw failure("P1017");
  } } }, async (h) => {
    const body = { content: "Sent without acknowledgement", sendKey: KEY };
    const unknown = await invoke(h, "POST", body);
    status(unknown, 503, "SEND_OUTCOME_UNKNOWN");
    check(committedMessages(h).length === 1 && h.state.receipts.length === 1 &&
      h.calls.some((event) => event.kind === "transaction" && event.phase === "ackLost") &&
      h.notifications.length === 0, "Adapter models stored effects without a known successful commit or notice attempt");
    const replay = await invoke(h, "POST", body);
    check(replay.status === 200 && replay.body.message?.id === h.state.receipts[0]?.messageId &&
      committedMessages(h).length === 1 && activityWrites(h).length === 1 && h.notifications.length === 0,
    "Same key reconciles unknown commit without repeating writes or notice");
  });
  await scenario("MSG-022", "lost HTTP response, replay in a newly loaded process model", {}, async (h) => {
    const body = { content: "Accepted before response loss", sendKey: KEY };
    let responseLost = false;
    try { await h.invoke("POST", body, { dropResponse: true }); } catch (error) {
      responseLost = error.message === "Synthetic transport discarded committed response";
    }
    check(responseLost && committedMessages(h).length === 1 && h.notifications.length === 1, "Modeled response loss happens after the actual handler completes and commits");
    const restarted = createHarness({ fixture: h.state });
    check(restarted.sourceHash === h.sourceHash, "New trusted VM loads the same route source with only persisted fixture state");
    const replay = await invoke(restarted, "POST", body);
    check(replay.status === 200 && replay.body.message?.id === h.state.receipts[0]?.messageId &&
      committedMessages(restarted).length === 1 && writes(restarted).length === 0 &&
      restarted.notifications.length === 0, "Fresh process model replays without another message, activity write or notice");
  });

  await scenario("MSG-023", "message deletion is a retained receipt tombstone", {}, async (h) => {
    const body = { content: "Stored before deletion", replyToId: "T1", sendKey: KEY };
    const accepted = await invoke(h, "POST", body);
    const id = accepted.body.message?.id;
    const deletion = await invoke(h, "DELETE", {}, { messageId: id });
    check(accepted.status === 200 && deletion.status === 200 && h.state.receipts[0]?.messageId === id,
      "Normal individual message deletion retains scoped original identity");
    const afterDeletion = writes(h).length;
    status(await invoke(h, "POST", body), 410, "SEND_MESSAGE_UNAVAILABLE");
    check(committedMessages(h).length === 0 && writes(h).length === afterDeletion && h.notifications.length === 1, "Replay cannot resurrect the deleted message or duplicate work");
  });
  await scenario("MSG-023", "conversation removal clears receipt scope and access", {}, async (h) => {
    const body = { content: "Temporary room history", sendKey: KEY };
    const accepted = await invoke(h, "POST", body);
    const deletion = await invoke(h, "DELETE");
    check(accepted.status === 200 && deletion.status === 200 && h.state.receipts.length === 0, "Synthetic conversation cascade removes receipt metadata");
    status(await invoke(h, "POST", body), 403, "SEND_ACCESS_DENIED");
    check(h.notifications.length === 1, "Deleted conversation replay attempts no notice");
  });

  await scenario("MSG-024", "revocation wins between entry guard and locked membership", { hooks: { before: ({ event, removeParticipant }) => {
    if (event.kind === "raw" && event.sql.includes('FROM "DirectMessageParticipant"')) removeParticipant("C1", "A");
  } } }, async (h) => {
    const denial = await invoke(h, "POST", { content: "Revoked", sendKey: KEY });
    status(denial, 403, "SEND_ACCESS_DENIED"); noEffects(h);
    check(!h.calls.some((event) => isReceipt(event, "findUnique")), "Locked authorization precedes any receipt inspection");
  });
  await scenario("MSG-024", "historical receipt is unavailable after losing membership", {}, async (h) => {
    const body = { content: "Before revocation", sendKey: KEY };
    const accepted = await invoke(h, "POST", body);
    h.removeParticipant("C1", "A");
    const writesBefore = writes(h).length;
    const readsBefore = h.calls.filter((event) => isReceipt(event, "findUnique")).length;
    const denial = await invoke(h, "POST", body);
    status(denial, 403, "SEND_ACCESS_DENIED");
    check(accepted.status === 200 && !JSON.stringify(denial.body).includes("Before revocation") &&
      readsBefore === h.calls.filter((event) => isReceipt(event, "findUnique")).length &&
      writes(h).length === writesBefore && h.notifications.length === 1, "No receipt disclosure, write, or notice after revocation");
  });
  await scenario("MSG-024", "same send key remains isolated across sender and conversation", {}, async (h) => {
    const original = await invoke(h, "POST", { content: "Original scoped message", sendKey: KEY });
    const peer = createHarness({ fixture: h.state, user: { id: "B", role: "USER" } });
    const peerSent = await invoke(peer, "POST", { content: "Peer scoped message", sendKey: KEY });
    const otherConversation = createHarness({ fixture: peer.state, conversationId: "C3" });
    const other = await invoke(otherConversation, "POST", { content: "Other conversation", sendKey: KEY });
    const outcome = [original, peerSent, other];
    check(outcome.every((r) => r.status === 200) && new Set(outcome.map((r) => r.body.message?.id)).size === 3 &&
      otherConversation.state.receipts.length === 3, "Same key has independent canonical results under changed authenticated scope");
    check(!JSON.stringify([peerSent.body, other.body]).includes("Original scoped message"), "Other scopes do not replay original content");
  });

  await scenario("MSG-025", "exact receipt uniqueness conflict reconciles on fresh authorized transaction", {}, async (h) => {
    const body = { content: "Existing accepted result", sendKey: KEY };
    const first = await invoke(h, "POST", body);
    const contender = createHarness({ fixture: h.state, forceInitialReceiptMiss: true });
    const replay = await invoke(contender, "POST", body);
    check(first.status === 200 && replay.status === 200 && replay.body.message?.id === first.body.message?.id,
      "Exact scoped constraint conflict resolves the previously committed canonical row");
    const transactions = contender.calls.filter((event) => event.kind === "transaction").map((event) => event.phase);
    check(transactions.indexOf("rolledBack") < transactions.lastIndexOf("begin") && transactions.includes("rolledBack") &&
      contender.calls.filter((event) => isReceipt(event, "findUnique")).length === 2,
    "Reconciliation does not use the failed transaction");
    check(writes(contender).length === 0 && contender.state.receipts.length === 1 && contender.notifications.length === 0, "Conflict replay has no second write or notice");
  });
  for (const [name, meta] of [
    ["named Prisma constraint", { target: "DirectMessageSendReceipt_scope_key" }],
    ["driver constraint index", { driverAdapterError: { cause: { kind: "UniqueConstraintViolation", constraint: { index: "DirectMessageSendReceipt_scope_key" } } } }],
    ["driver constraint fields", { driverAdapterError: { cause: { kind: "UniqueConstraintViolation", constraint: { fields: ["senderId", "conversationId", "sendKey"] } } } }],
  ]) await scenario("MSG-025", "exact " + name, {}, async (h) => {
    const body = { content: "Existing accepted result", sendKey: KEY };
    const first = await invoke(h, "POST", body);
    const contender = createHarness({ fixture: h.state, forceInitialReceiptMiss: true, hooks: { before: ({ event }) => {
      if (isReceipt(event, "create")) throw failure("P2002", meta);
    } } });
    const replay = await invoke(contender, "POST", body);
    check(first.status === 200 && replay.status === 200 && first.body.message?.id === replay.body.message?.id,
      "An exact supported uniqueness identity reaches fresh replay lookup");
    check(writes(contender).length === 0 && contender.notifications.length === 0, "Reconciliation is read-only and does not retry a notice");
  });
  for (const [name, meta] of [
    ["unrelated column", { modelName: "DirectMessageSendReceipt", target: ["id"] }],
    ["wrong model", { modelName: "DirectMessage", target: ["senderId", "conversationId", "sendKey"] }],
    ["mixed columns", { target: ["senderId", "conversationId", "sendKey", "id"] }],
    ["absent classification", undefined],
  ]) await scenario("MSG-025", "unrelated uniqueness " + name, { hooks: { before: ({ event }) => {
    if (isReceipt(event, "create")) throw failure("P2002", meta);
  } } }, async (h) => {
    status(await invoke(h, "POST", { content: "Synthetic unexpected database conflict", sendKey: KEY }), 503, "SEND_NOT_COMMITTED");
    noEffects(h);
    check(h.calls.filter((event) => event.kind === "transaction" && event.phase === "begin").length === 1, "Unrelated uniqueness does not reconcile or retry as a scoped replay");
  });

  await scenario("MSG-026", "conversation activity is monotonic and replay does not update it", {}, async (h) => {
    h.setTime(stamp(120));
    const first = await invoke(h, "POST", { content: "First committed", sendKey: KEY });
    const firstActivity = h.state.conversations[0].updatedAt.getTime();
    h.setTime(stamp(90));
    const second = await invoke(h, "POST", { content: "Second committed", sendKey: OTHER_KEY });
    check(first.status === 200 && second.status === 200 && firstActivity === stamp(120).getTime() &&
      h.state.conversations[0].updatedAt.getTime() === firstActivity && activityWrites(h).length === 2,
    "A later transaction with an earlier application timestamp cannot move activity backwards");
    h.setTime(stamp(150));
    const replay = await invoke(h, "POST", { content: "First committed", sendKey: KEY });
    check(replay.status === 200 && activityWrites(h).length === 2 &&
      h.state.conversations[0].updatedAt.getTime() === firstActivity && h.notifications.length === 2, "Replay does not change activity or notices");
  });
  for (const [name, options, expectedAttempts] of [
    ["throwing notification helper", { notificationFailure: "throws" }, 1],
    ["nonfatal helper persistence failure", { notificationFailure: true }, 1],
    ["optional peer lookup failure", { hooks: { before: ({ event }) => { if (isRecipientRead(event)) throw failure("P1001"); } } }, 0],
  ]) await scenario("MSG-026", name, options, async (h) => {
    const body = { content: "Acknowledged despite optional failure", sendKey: KEY };
    const first = await invoke(h, "POST", body);
    const replay = await invoke(h, "POST", body);
    check(first.status === 200 && replay.status === 200 && first.body.message?.id === replay.body.message?.id,
      "Known committed send stays a success despite an optional postcommit failure");
    check(h.notifications.length === expectedAttempts && h.deliveredNotifications.length === 0 &&
      committedMessages(h).length === 1 && h.state.receipts.length === 1,
    "No false evidence of notification delivery and replay never attempts it");
  });

  await scenario("MSG-027", "receipt minimum retention and no implicit expiration-based recreation", {}, async (h) => {
    const body = { content: "Retention marker", sendKey: KEY };
    const first = await invoke(h, "POST", body);
    const receipt = h.state.receipts[0];
    const dayMs = 24 * 60 * 60 * 1000;
    check(first.status === 200 && receipt?.retainUntil.getTime() - receipt?.createdAt.getTime() >= 7 * dayMs,
      "Persisted retention timestamp spans at least seven days");
    h.removeMessage(first.body.message?.id);
    for (const elapsed of [dayMs, 7 * dayMs, 7 * dayMs + 1]) {
      h.setTime(new Date(receipt?.createdAt.getTime() + elapsed));
      status(await invoke(h, "POST", body), 410, "SEND_MESSAGE_UNAVAILABLE");
    }
    check(h.state.receipts.length === 1 && committedMessages(h).length === 0 && h.notifications.length === 1,
      "No lazy purge or resurrection at or beyond retention eligibility while evidence still exists");
  });
}

async function main() {
  for (const target of ["T1", "T2", " T2 "]) await scenario("MSG-001", `valid reply ${target.trim()} ${target !== target.trim() ? "trimmed" : "plain"}`, {}, async (h) => {
    const response = await invoke(h, "POST", { content: "  New synthetic message  ", replyToId: target });
    check(response.status === 200, "Valid own/peer reply succeeds"); shape(response.body.message);
    check(eq(response.body.message?.replyTo, { id: target.trim(), content: target.trim() === "T1" ? "Synthetic own target" : "Synthetic peer target", senderId: target.trim() === "T1" ? "A" : "B" }), "Correct same-conversation quote");
    const row = h.state.messages.find((m) => m.id === response.body.message?.id);
    check(row?.conversationId === "C1" && row.senderId === "A" && row.content === "New synthetic message" && row.state === "SENT" && row.replyToId === target.trim(), "Persisted normalized relation, sender, content and state");
    check(h.notifications.length === 1 && h.notifications[0].userId === "B" && h.notifications[0].message === '"New synthetic message"', "One peer notification previews new content");
    check(h.mutations.filter((m) => m.model === "conversation" && m.operation === "update").length === 1, "Conversation activity update preserved");
    for (const reader of ["A", "B"]) {
      const view = createHarness({ fixture: h.state, user: { id: reader, role: "USER" } });
      const get = await view.invoke("GET");
      check(get.status === 200 && get.body.messages.find((m) => m.id === row?.id)?.replyTo?.id === target.trim(), `GET quote preserved for reader ${reader}`);
    }
  });
  for (const target of ["TF_CANARY_ID", "TF_SECOND"]) await scenario("MSG-002", "foreign target rejection", {}, async (h) => {
    const r = await invoke(h, "POST", { content: "Harmless new content", replyToId: target }); generic400(r); noEffects(h); noForeign(h, r);
    check(h.calls.some((c) => c.kind === "rate" && c.key === "msg:A" && c.limiterIdentity), "Existing per-user limiter remains checked");
  });
  const publicErrors = [];
  for (const target of ["TF_CANARY_ID", "MISSING", "DELETED"]) await scenario("MSG-003", `unavailable ${target === "TF_CANARY_ID" ? "foreign" : target.toLowerCase()}`, {}, async (h) => {
    const r = await invoke(h, "POST", { content: "Harmless", replyToId: target }); publicErrors.push({ status: r.status, body: r.body }); generic400(r); noEffects(h); noForeign(h, r);
    check(h.logs.length === 0, "Expected unavailable target is not logged as raw ORM error");
    if (publicErrors.length === 3) check(publicErrors.every((v) => eq(v, publicErrors[0])), "Foreign/missing/deleted errors are identical");
  });
  await scenario("MSG-004", "dual membership cannot cross-link", {}, async (h) => {
    const bad = await invoke(h, "POST", { content: "New content", replyToId: "T3_CANARY_ID" }); generic400(bad); noEffects(h); noForeign(h, bad);
    const good = await invoke(h, "POST", { content: "Own conversation", replyToId: "T3_CANARY_ID" }, { conversationId: "C3" });
    check(good.status === 200 && good.body.message?.replyTo?.id === "T3_CANARY_ID", "Same target is allowed in its own conversation");
  });
  for (const reader of ["A", "B"]) {
    const fixture = defaultFixture(); fixture.messages.push({ ...fixture.messages[0], id: "LEGACY", content: "Authorized legacy root", replyToId: "TF_CANARY_ID", createdAt: stamp(8) });
    await scenario("MSG-005", `legacy foreign relation GET by ${reader}`, { fixture, user: { id: reader, role: "USER" } }, async (h) => {
      const r = await invoke(h, "GET"); check(r.status === 200, "Authorized roots remain visible");
      const root = r.body.messages?.find((m) => m.id === "LEGACY"); check(root?.content === "Authorized legacy root" && root.replyTo === null, "Legacy root retained with null quote"); shape(root); noForeign(h, r);
      check(h.state.messages.find((m) => m.id === "LEGACY").replyToId === "TF_CANARY_ID", "Historical relationship was not rewritten");
    });
  }
  for (const [category, reply] of [["omitted", undefined], ["null", null], ["empty", ""], ["whitespace", " \t \n "]]) await scenario("MSG-006", `optional ${category}`, {}, async (h) => {
    const body = { content: "Ordinary message" }; if (category !== "omitted") body.replyToId = reply;
    const r = await invoke(h, "POST", body); check(r.status === 200 && r.body.message?.replyTo === null, "Ordinary message preserves null quote"); shape(r.body.message);
    check(h.state.messages.at(-1).replyToId === null && reads(h).length === 0 && validationReads(h).length === 0 && h.state.receipts.length === 0, "No reply relation or target lookup");
    check(h.notifications.length === 1 && writes(h).length === 2, "Ordinary send effects preserved");
  });
  for (const [category, value] of [["false", false], ["true", true], ["zero", 0], ["one", 1], ["array", []], ["object", { arbitrary: "synthetic" }], ["overlength", "x".repeat(101)], ["unusual absent", "not/cuid:but-bounded"]]) await scenario("MSG-007", category, {}, async (h) => {
    const r = await invoke(h, "POST", { content: "Valid", replyToId: value }); generic400(r); noEffects(h);
    check(validationReads(h).length === (category === "unusual absent" ? 1 : 0), "Malformed values rejected before target lookup; bounded IDs use lookup");
  });
  const unusualFixture = defaultFixture(); unusualFixture.messages.push({ ...unusualFixture.messages[0], id: "x".repeat(100) });
  await scenario("MSG-007", "100-character existing identifier", { fixture: unusualFixture }, async (h) => { const r = await invoke(h, "POST", { content: "Valid", replyToId: "x".repeat(100) }); check(r.status === 200 && r.body.message?.replyTo?.id.length === 100, "No invented CUID regex; 100-character existing ID accepted"); });
  for (const [category, user, expected] of [["anonymous", null, 401], ["invalid session boundary", null, 401], ["expired boundary", null, 401], ["revoked boundary", null, 401], ["banned boundary", null, 401], ["deleted boundary", null, 401], ["nonmember", { id: "E", role: "USER" }, 403], ["admin nonmember", { id: "F", role: "ADMIN" }, 403]]) for (const method of ["GET", "POST"]) await scenario("MSG-008", `${category} ${method}`, { user }, async (h) => {
    const r = await invoke(h, method, { content: "Valid", replyToId: "TF_CANARY_ID" }); check(r.status === expected, "Canonical auth/member boundary preserves status");
    check(reads(h).length === 0 && validationReads(h).length === 0 && h.mutations.length === 0 && h.notifications.length === 0, "No sensitive lookup or side effects before failing guard");
    check(!h.calls.some((c) => c.kind === "rate" || c.kind === "json"), "Guard dominates rate limit and body parse"); noForeign(h, r);
  });
  await scenario("MSG-009", "rate denied", { rateDenied: true }, async (h) => {
    const r = await invoke(h, "POST", { content: "Valid", replyToId: "T2" }); check(r.status === 429 && Object.keys(r.headers).includes("Retry-After"), "Rate response and header boundary preserved");
    check(h.calls.find((c) => c.kind === "rate")?.limiterIdentity && h.calls.find((c) => c.kind === "rate")?.key === "msg:A", "Configured limiter and per-user identity passed unchanged");
    check(!h.calls.some((c) => c.kind === "json") && reads(h).length === 0 && validationReads(h).length === 0, "Limiter denies before body or target lookup"); noEffects(h);
  });
  for (const [category, content] of [["missing", undefined], ["blank", "  "], ["numeric", 1], ["object", {}], ["2001 characters", "x".repeat(2001)]]) await scenario("MSG-009", category, {}, async (h) => {
    const r = await invoke(h, "POST", { content, replyToId: "T2" }); check(r.status === 400 && r.body.error.startsWith("Message content"), "Existing content rejection preserved"); noEffects(h);
    check(reads(h).length === 0 && validationReads(h).length === 0 && h.calls.findIndex((c) => c.kind === "rate") < h.calls.findIndex((c) => c.kind === "json"), "Rate and content checks precede target reads");
  });
  await scenario("MSG-009", "2000-character valid boundary", {}, async (h) => { const r = await invoke(h, "POST", { content: "x".repeat(2000), replyToId: "T2" }); check(r.status === 200 && r.body.message?.content.length === 2000, "Maximum content remains valid"); });
  const batchFixture = defaultFixture();
  batchFixture.messages = batchFixture.messages.filter((m) => m.conversationId !== "C1");
  for (let n = 0; n < 105; n++) batchFixture.messages.push({ id: `ROOT${String(n).padStart(3, "0")}`, conversationId: "C1", senderId: n % 2 ? "A" : "B", content: `Root ${n}`, state: "SENT", replyToId: n === 1 ? "TF_CANARY_ID" : n % 3 === 0 ? "OUTSIDE" : null, createdAt: stamp(n), updatedAt: stamp(n) });
  batchFixture.messages.push({ ...batchFixture.messages.at(-1), id: "OUTSIDE", content: "Outside page target", replyToId: "TF_CANARY_ID", createdAt: stamp(200) });
  await scenario("MSG-010", "bounded deduplicated batch and outside-page target", { fixture: batchFixture }, async (h) => {
    const r = await invoke(h, "GET"); check(r.status === 200 && r.body.messages?.length === 100, "Existing root cap preserved");
    check(r.body.messages.every((m, i) => m.id === `ROOT${String(i).padStart(3, "0")}`), "Ascending earliest roots preserved");
    check(r.body.messages[0].replyTo?.id === "OUTSIDE" && r.body.messages[1].replyTo === null, "Outside-page valid target resolves and foreign target is null");
    r.body.messages.forEach(shape); noForeign(h, r);
    const quotes = quoteReads(h); check(quotes.length === 1 && quotes[0].args.where.conversationId === "C1", "One destination-scoped quote query");
    const ids = quotes[0]?.args.where.id?.in || [];
    check(ids.length === 2 && new Set(ids).size === ids.length && ids.length <= 100, "Bounded deduplicated target identifiers");
    const update = h.calls.find((c) => c.model === "directMessage" && c.operation === "updateMany");
    check(eq(update?.args.where, { conversationId: "C1", senderId: { not: "A" }, state: { not: "READ" } }), "READ update remains scoped to other sender in destination");
    check(eq(Object.keys(r.body).sort(), ["success", "messages", "otherUser"].sort()) && r.body.otherUser?.id === "B", "GET envelope and peer projection retained");
  });
  await scenario("MSG-010", "zero targets skips quote query", {}, async (h) => { const r = await invoke(h, "GET"); check(r.status === 200 && quoteReads(h).length === 0 && reads(h).length === 1, "No unnecessary quote query without target IDs"); });
  await scenario("MSG-011", "delete before create produces reply FK", { hooks: { before: ({ event, removeMessage }) => { if (isMessage(event, "create")) removeMessage("T2"); } } }, async (h) => {
    const r = await invoke(h, "POST", { content: "Race", replyToId: "T2" }); generic400(r); noEffects(h); noForeign(h, r);
    check(validationReads(h).length === 2, "Create-time expected reply FK is confirmed with scoped absence recheck");
    check(h.logs.length === 0, "Expected deletion race does not log raw error");
  });
  await scenario("MSG-012", "target deleted after committed reply before replay", {}, async (h) => {
    const body = { content: "Committed reply", replyToId: "T2", sendKey: KEY };
    const initial = await invoke(h, "POST", body);
    check(initial.status === 200 && initial.body.message?.replyTo?.id === "T2", "Original valid target is present in the authorized committed response");
    h.removeMessage("T2");
    const replay = await invoke(h, "POST", body);
    check(replay.status === 200 && replay.body.message?.id === initial.body.message?.id && replay.body.message?.replyTo === null, "Original reply intent still matches and fresh projection degrades SetNull to null");
    check(committedMessages(h).length === 1 && committedMessages(h)[0]?.replyToId === null && h.notifications.length === 1, "Deleted target did not recreate the root or notice");
  });
  const getDeleteFixture = defaultFixture(); getDeleteFixture.messages.push({ ...getDeleteFixture.messages[0], id: "CHILD", replyToId: "T2" });
  await scenario("MSG-012", "delete between root read and GET quote read", { fixture: getDeleteFixture, hooks: { after: ({ event, removeMessage }) => { if (isMessage(event, "findMany") && !event.args.select) removeMessage("T2"); } } }, async (h) => {
    const r = await invoke(h, "GET"); check(r.status === 200 && r.body.messages?.find((m) => m.id === "CHILD")?.replyTo === null, "GET fresh quote lookup suppresses deleted target");
    check(h.state.messages.find((m) => m.id === "CHILD")?.replyToId === null, "Synthetic SetNull relationship observed, not database proof");
  });
  for (const stage of ["validation", "create"]) await scenario("MSG-013", "unexpected " + stage + " fault", { hooks: { before: ({ event }) => {
    if ((stage === "validation" && isTargetLock(event)) || (stage === "create" && isMessage(event, "create"))) throw failure("P1001");
  } } }, async (h) => {
    const r = await invoke(h, "POST", { content: "Fault test", replyToId: "T2", sendKey: KEY });
    status(r, 503, "SEND_NOT_COMMITTED"); noForeign(h, r); noEffects(h);
    check(committedMessages(h).length === 0 && h.state.receipts.length === 0, "Precommit failure rolls back inserted receipt and any message");
  });
  await scenario("MSG-013", "optional quote projection fails after accepted result exists", { hooks: { before: ({ event }) => {
    if (isQuote(event)) throw failure("P1001");
  } } }, async (h) => {
    const body = { content: "Accepted reply", replyToId: "T2", sendKey: KEY };
    const first = await invoke(h, "POST", body);
    const replay = await invoke(h, "POST", body);
    check(first.status === 200 && first.body.message?.replyTo?.id === "T2", "New send prepared safe quote data before commit");
    check(replay.status === 200 && replay.body.message?.id === first.body.message?.id && replay.body.message?.replyTo === null, "Optional quote failure preserves proven canonical success with null quote");
    check(committedMessages(h).length === 1 && h.state.receipts.length === 1 && activityWrites(h).length === 1 && h.notifications.length === 1, "Replay projection fault does not recreate committed effects");
    noForeign(h, replay);
  });
  const getFaultFixture = defaultFixture(); getFaultFixture.messages.push({ ...getFaultFixture.messages[0], id: "CHILD", replyToId: "T2" });
  await scenario("MSG-013", "GET batch fault", { fixture: getFaultFixture, hooks: { before: ({ event }) => { if (isQuote(event)) throw failure("P1001"); } } }, async (h) => { const r = await invoke(h, "GET"); check(r.status === 500 && eq(r.body, { error: "Failed to fetch messages" }), "GET quote failure remains generic 500"); noForeign(h, r); });
  const fkVariants = [
    ["legacy named reply constraint", { field_name: "DirectMessage_replyToId_fkey" }, true],
    ["reply field name", { field_name: "replyToId" }, true],
    ["adapter index", { driverAdapterError: { cause: { kind: "ForeignKeyConstraintViolation", constraint: { index: "DirectMessage_replyToId_fkey" } } } }, true],
    ["adapter field", { driverAdapterError: { cause: { kind: "ForeignKeyConstraintViolation", constraint: { fields: ["replyToId"] } } } }, true],
    ["sender FK", { field_name: "DirectMessage_senderId_fkey" }, false],
    ["conversation FK", { field_name: "DirectMessage_conversationId_fkey" }, false],
    ["unknown meta", undefined, false],
    ["adapter unrelated fields", { driverAdapterError: { cause: { kind: "ForeignKeyConstraintViolation", constraint: { fields: ["senderId"] } } } }, false],
    ["adapter mixed fields", { driverAdapterError: { cause: { kind: "ForeignKeyConstraintViolation", constraint: { fields: ["replyToId", "senderId"] } } } }, false],
  ];
  for (const [name, meta, expected] of fkVariants) await scenario("MSG-013", `P2003 ${name} with absent target`, { hooks: { before: ({ event, removeMessage }) => { if (isMessage(event, "create")) { removeMessage("T2"); throw failure("P2003", meta); } } } }, async (h) => {
    const r = await invoke(h, "POST", { content: "FK fault", replyToId: "T2" }); check(r.status === (expected ? 400 : 503), "Only identified reply FK plus absence maps to 400"); noEffects(h); noForeign(h, r);
    if (expected) generic400(r);
  });
  await scenario("MSG-013", "reply FK with target still present", { hooks: { before: ({ event }) => { if (isMessage(event, "create")) throw failure("P2003", { field_name: "DirectMessage_replyToId_fkey" }); } } }, async (h) => { const r = await invoke(h, "POST", { content: "Fault", replyToId: "T2" }); status(r, 503, "SEND_NOT_COMMITTED"); noEffects(h); });
  await scenario("MSG-013", "absence recheck fault", { hooks: { before: ({ event, removeMessage }) => {
    if (isMessage(event, "create")) { removeMessage("T2"); throw failure("P2003", { field_name: "DirectMessage_replyToId_fkey" }); }
    if (isValidation(event)) throw failure("P1001");
  } } }, async (h) => { const r = await invoke(h, "POST", { content: "Fault", replyToId: "T2" }); status(r, 503, "SEND_NOT_COMMITTED"); noEffects(h); });
  for (const [name, body, notificationFailure] of [["ordinary", { content: "n".repeat(80) }, false], ["valid reply", { content: "New preview", replyToId: "T2" }, false], ["foreign rejection", { content: "Harmless", replyToId: "TF_CANARY_ID" }, false], ["helper nonfatal failure", { content: "New preview", replyToId: "T2" }, true]]) await scenario("MSG-014", name, { notificationFailure }, async (h) => {
    const r = await invoke(h, "POST", body);
    if (name === "foreign rejection") { generic400(r); noEffects(h); } else {
      check(r.status === 200 && h.notifications.length === 1, "Successful send retains one notification attempt even helper nonfatal failure");
      const notice = h.notifications[0]; check(notice.userId === "B" && notice.type === "DIRECT_MESSAGE" && notice.title === "New Message from Display A", "Recipient/type/display title preserved");
      check(notice.message === (name === "ordinary" ? `"${"n".repeat(62)}..."` : '"New preview"'), "New-message preview preserves 65/62 truncation");
    } noForeign(h, r);
  });
  for (const method of ["GET", "POST"]) {
    const fixture = defaultFixture(); fixture.participants = fixture.participants.filter((p) => p.conversationId !== "C1" || p.userId !== "A");
    await scenario("MSG-015", `membership removed before entry ${method}`, { fixture }, async (h) => { const r = await invoke(h, method, { content: "Valid", replyToId: "TF_CANARY_ID" }); check(r.status === 403, "Before-entry membership absence denied"); noEffects(h); noForeign(h, r); });
    await scenario("MSG-015", `conversation removed after entry guard ${method}`, { hooks: { after: ({ event, removeConversation }) => { if (event.model === "directMessageParticipant") removeConversation("C1"); } } }, async (h) => {
      const r = await invoke(h, method, { content: "Valid", replyToId: "T2" }); check(method === "POST" ? r.status === 403 : [200, 400, 500].includes(r.status), "POST rechecks deletion under lock and GET keeps its existing entry boundary"); noForeign(h, r);
      check(!h.state.conversations.some((c) => c.id === "C1") && !h.state.messages.some((m) => m.conversationId === "C1"), "Synthetic cascade leaves no destination rows");
      check(h.notifications.length === 0, "No notification after deleted conversation rejected create");
    });
  }
  for (const [name, user, messageId, expected] of [["own single", { id: "A", role: "USER" }, "T1", 200], ["peer single", { id: "A", role: "USER" }, "T2", 403], ["admin single", { id: "F", role: "ADMIN" }, "T2", 200], ["outsider peer", { id: "E", role: "USER" }, "T2", 403], ["wrong conversation", { id: "A", role: "USER" }, "TF_CANARY_ID", 404], ["missing", { id: "A", role: "USER" }, "MISSING", 404], ["participant conversation", { id: "A", role: "USER" }, undefined, 200], ["admin conversation", { id: "F", role: "ADMIN" }, undefined, 200], ["outsider conversation", { id: "E", role: "USER" }, undefined, 403], ["anonymous", null, undefined, 401]]) await scenario("MSG-016", name, { user }, async (h) => {
    const r = await invoke(h, "DELETE", {}, { messageId }); check(r.status === expected, "Existing DELETE status/ownership/ADMIN behavior preserved");
    check(h.notifications.length === 0, "DELETE produces no notification");
    if (expected === 200 && !messageId) check(!h.state.messages.some((m) => m.conversationId === "C1") && !h.state.participants.some((p) => p.conversationId === "C1"), "Synthetic conversation cascade behavior preserved");
  });
  for (const method of ["GET", "POST"]) {
    const fixture = defaultFixture(); fixture.messages.push({ ...fixture.messages[0], id: "LEGACY", replyToId: "TF_CANARY_ID" });
    await scenario("MSG-017", `independent query-scope trap ${method}`, { fixture, trapUnscoped: true }, async (h) => {
      const r = await invoke(h, method, { content: "Harmless", replyToId: "TF_CANARY_ID" });
      if (method === "POST") { generic400(r); noEffects(h); } else check(r.status === 200 && r.body.messages?.find((m) => m.id === "LEGACY")?.replyTo === null, "Actual GET safely projects legacy foreign relation under trap");
      check(!h.retrievals.some((e) => !e.explicitlyScoped), "All actual content retrievals carry destination scope"); noForeign(h, r);
    });
  }
  await durableSendScenarios();
  const cases = Array.from({ length: 27 }, (_, i) => {
    const id = `MSG-${String(i + 1).padStart(3, "0")}`;
    const variants = rows.filter((r) => r.id === id);
    return { id, level: "L", result: variants.length && variants.every((r) => r.result === "PASS") ? "PASS" : "FAIL", variants: variants.length,
      assertions: variants.reduce((n, r) => n + r.assertions.length, 0), failedAssertions: variants.reduce((n, r) => n + r.assertions.filter((a) => a.result === "FAIL").length, 0),
      limitation: [11, 12, 15].includes(i + 1) ? "Deterministic synthetic branch/barrier only; real FK, SetNull, cascade and transaction behavior BLOCKED at D" : i + 1 === 8 ? "Canonical auth boundary substituted; real session/account eligibility BLOCKED at H/D" : i + 1 === 16 ? "DELETE handlers and DTO verified locally; frontend state/rendering BLOCKED at H" : i + 1 === 17 ? "Actual handler and query trap only; real Prisma/schema corroboration BLOCKED at D" :
        i + 1 >= 18 ? "Handler with deterministic transaction, clock and fault substitutes; real constraints, lock ordering, HTTP, browser and provider behavior unverified" : "Dependency-isolated handler verification only; no real services", };
  });
  const blocked = cases.flatMap(({ id }) => ["D", "H"].map((level) => ({ id, level, result: "BLOCKED", reason: level === "D" ? "No approved disposable PostgreSQL environment; no database connection attempted" : "No approved isolated HTTP/browser/session environment; no HTTP server or browser started" })));
  const output = {
    phase, generatedAt: new Date().toISOString(), head: cp.execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(),
    routeSourceSha256: rows[0].sourceHash,
    testSourceSha256: crypto.createHash("sha256").update(fs.readFileSync(__filename)).digest("hex"),
    harnessSourceSha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(__dirname, "lib/messaging-route-harness.mjs"))).digest("hex"),
    execution: { actualHandlers: ["GET", "POST", "DELETE"], transpiler: "Installed TypeScript transpileModule", applicationImports: "Exact allowlisted dependency substitutes and Node hash primitives; every other import throws", processAndEnvironmentInVm: "Absent", networkInVm: "No fetch, socket, HTTP or network imports exposed", liveDatabase: false, liveAuth: false, liveRedis: false, liveNotification: false, warning: "Node VM is not a hostile-code sandbox. Transaction journal, deterministic queue, SQL lock shape, clock, receipt uniqueness and transport failures are simulations; this is not Prisma, PostgreSQL, Next.js, browser or production proof." },
    summary: { cases: cases.length, casePass: cases.filter((r) => r.result === "PASS").length, caseFail: cases.filter((r) => r.result === "FAIL").length, variants: rows.length, variantPass: rows.filter((r) => r.result === "PASS").length, variantFail: rows.filter((r) => r.result === "FAIL").length, assertions: rows.reduce((n, r) => n + r.assertions.length, 0), failedAssertions: rows.reduce((n, r) => n + r.assertions.filter((a) => a.result === "FAIL").length, 0), blockedLevels: blocked.length }, cases, blocked, variants: rows,
  };
  const file = path.join(destination, `${phase}-messaging-results.json`);
  fs.writeFileSync(file, `${JSON.stringify(output, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ phase, ...output.summary, routeSourceSha256: output.routeSourceSha256, testSourceSha256: output.testSourceSha256, evidence: file }, null, 2));
  for (const c of cases) console.log(`${c.id} L ${c.result}: ${c.variants} variants, ${c.assertions} assertions, ${c.failedAssertions} failed`);
  if (output.summary.failedAssertions) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 2; });
