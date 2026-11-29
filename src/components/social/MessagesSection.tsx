// Relative Path: src/components/social/MessagesSection.tsx
"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DeleteConversationModal } from "@/components/social/DeleteConversationModal";

const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 30_000;
const PENDING_SEND_MARKERS = "govstudyx:message-send-pending:v1";

type Reply = { id: string; content: string; senderId: string };
type ChatMessage = Reply & {
  senderName: string | null;
  state: "SENT" | "DELIVERED" | "READ";
  createdAt: string;
  replyTo: Reply | null;
};
type Draft = { content: string; reply: Reply | null };
type Account = { id: string };
type ChatScope = { account: Account; conversationId: string };
type SendIntent = ChatScope & {
  key: string;
  startedAt: number;
  startedMonotonic: number;
  draft: Draft;
  content: string;
  replyToId: string | null;
  uncertain: boolean;
};
type SendNotice = {
  kind: "retry" | "detached" | "expired" | "info";
  text: string;
  startedAt?: number;
};
type SendMarker = { conversationId: string; startedAt: number };

const EMPTY_DRAFT: Draft = { content: "", reply: null };
const EXPIRED_NOTICE: SendNotice = {
  kind: "expired",
  text: "The 24-hour retry window ended. The earlier send might have arrived. Check the conversation before starting a new send.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isReply(value: unknown): value is Reply {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0 &&
    typeof value.content === "string" && typeof value.senderId === "string";
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (!isRecord(value)) return false;

  return (
    (typeof value.senderName === "string" ||
      value.senderName === null) &&
    (value.state === "SENT" ||
      value.state === "DELIVERED" ||
      value.state === "READ") &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (value.replyTo === null || isReply(value.replyTo)) &&
    isReply(value)
  );
}

function insideRetryWindow(startedAt: number) {
  const age = Date.now() - startedAt;
  return Number.isFinite(age) && age >= 0 && age < RETRY_WINDOW_MS;
}

function canRetry(intent: SendIntent) {
  return insideRetryWindow(intent.startedAt) && performance.now() - intent.startedMonotonic < RETRY_WINDOW_MS;
}

function readMarkers() {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(PENDING_SEND_MARKERS) ?? "null");
    if (!isRecord(value) || typeof value.accountId !== "string" || !Array.isArray(value.markers)) {
      return null;
    }
    const markers = value.markers.filter((marker): marker is SendMarker =>
      isRecord(marker) && typeof marker.conversationId === "string" &&
        typeof marker.startedAt === "number" && insideRetryWindow(marker.startedAt),
    );
    return { accountId: value.accountId, markers };
  } catch {
    return null;
  }
}

function writeMarkers(accountId: string, markers: SendMarker[]) {
  try {
    if (markers.length) sessionStorage.setItem(PENDING_SEND_MARKERS, JSON.stringify({ accountId, markers }));
    else sessionStorage.removeItem(PENDING_SEND_MARKERS);
  } catch {
    // Storage may be disabled. The live-tab retry remains available in memory.
  }
}

function rememberMarker(intent: SendIntent) {
  const saved = readMarkers();
  const markers = saved?.accountId === intent.account.id ? saved.markers : [];
  writeMarkers(intent.account.id, [
    ...markers.filter((marker) => marker.conversationId !== intent.conversationId),
    { conversationId: intent.conversationId, startedAt: intent.startedAt },
  ]);
}

function forgetMarker(scope: ChatScope, startedAt?: number) {
  const saved = readMarkers();
  if (saved?.accountId !== scope.account.id) return;
  writeMarkers(scope.account.id, saved.markers.filter((marker) =>
    marker.conversationId !== scope.conversationId ||
    (startedAt !== undefined && marker.startedAt !== startedAt),
  ));
}

function describeRejection(status: number, code: unknown): string | null {
  if (status === 429) return "Sending is temporarily limited. Wait a moment before trying again.";
  if (status === 401 && code === "SEND_UNAUTHORIZED") return "Sign in again before sending.";
  if (status === 403 && code === "SEND_ACCESS_DENIED") return "You no longer have access to send in this conversation.";
  if (status === 409 && code === "SEND_ACCOUNT_CHANGED") return "Your account changed. This attempt was stopped.";
  if (status === 400 && code === "SEND_REPLY_UNAVAILABLE") return "The reply is unavailable. Remove the selected reply or choose another message.";
  if (status === 400 && code === "SEND_INVALID_REQUEST") return "The message was rejected. Check the draft and try again.";
  if (status === 503 && code === "SEND_NOT_COMMITTED") return "This attempt did not save. You can try again.";
  return null;
}

export default function MessagesSection() {
  const [conversations, setConversations] = useState<any[]>([]);
  const [classmates, setClassmates] = useState<any[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<any>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [convToDelete, setConvToDelete] = useState<{ id: string; name: string } | null>(null);
  const [deletingConv, setDeletingConv] = useState(false);
  
  const [loadingConv, setLoadingConv] = useState(true);
  const [loadingChat, setLoadingChat] = useState(false);
  
  const [{ content: newMessage, reply: replyingTo }, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [sendNotice, setSendNotice] = useState<SendNotice | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const currentAccount = useRef<Account | null>(null);
  const activeChat = useRef<ChatScope | null>(null);
  const drafts = useRef(new Map<string, Draft>());
  const uncertainSends = useRef(new Map<string, SendIntent>());
  const sendNotices = useRef(new Map<string, SendNotice>());
  const requestInFlight = useRef<SendIntent | null>(null);
  const accountLoad = useRef(0);
  const messageMutation = useRef(0);

  const quickEmojis = ["😊", "👍", "🎉", "💯", "📚", "✍️", "🤔", "👏", "🔥", "❤️"];

  // Fetch current user ID and conversations list
  const loadConversations = useCallback(async () => {
    const load = ++accountLoad.current;
    try {
      const meRes = await fetch("/api/auth/me", { cache: "no-store" });
      if (load !== accountLoad.current) return;
      if (meRes.ok || meRes.status === 401 || meRes.status === 403) {
        const meData: unknown = meRes.ok ? await meRes.json() : null;
        if (load !== accountLoad.current) return;
        const owner = isRecord(meData) && isRecord(meData.user) ? meData.user.id : null;
        const ownerId = typeof owner === "string" && owner ? owner : null;
        if (ownerId !== (currentAccount.current?.id ?? null)) {
          currentAccount.current = ownerId ? { id: ownerId } : null;
          activeChat.current = null;
          drafts.current.clear();
          uncertainSends.current.clear();
          sendNotices.current.clear();
          setCurrentUserId(ownerId);
          setActiveConvId(null);
          setActiveConversation(null);
          setMessages([]);
          setDraft(EMPTY_DRAFT);
          setSendNotice(null);
          setConversations([]);
          setClassmates([]);
        }
        const saved = readMarkers();
        if (ownerId && saved?.accountId === ownerId) writeMarkers(ownerId, saved.markers);
        else if (ownerId && saved) writeMarkers("", []);
      }
      if (!currentAccount.current) return;

      const res = await fetch("/api/social/messages/conversations");
      if (res.ok) {
        const data = await res.json();
        if (load !== accountLoad.current) return;
        setConversations(data.conversations || []);
      }

      // Also load connected classmates to allow starting new chats
      const classmatesRes = await fetch("/api/social/classmates");
      if (classmatesRes.ok) {
        const classmatesData = await classmatesRes.json();
        if (load !== accountLoad.current) return;
        setClassmates(classmatesData.classmates || []);
      }
    } catch (err) {
      console.error("Failed to load conversations:", err);
    } finally {
      if (load === accountLoad.current) setLoadingConv(false);
    }
  }, []);

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  // Poll active chat messages every 4 seconds
  useEffect(() => {
    const scope = activeChat.current;
    if (!scope || scope.conversationId !== activeConvId || scope.account.id !== currentUserId) return;
    const controller = new AbortController();
    let polling = false;

    const fetchMessages = async () => {
      if (polling) return;
      polling = true;
      const revision = messageMutation.current;
      try {
        const res = await fetch(`/api/social/messages/${scope.conversationId}`, { signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          if (controller.signal.aborted || activeChat.current !== scope || messageMutation.current !== revision) return;
          const loaded: ChatMessage[] = Array.isArray(data.messages)
            ? data.messages.filter(isChatMessage)
            : [];
          setMessages([...new Map(loaded.map((message) => [message.id, message])).values()]);
          setActiveConversation(data.otherUser || null);
        } else if ((res.status === 401 || res.status === 403) && activeChat.current === scope) {
          setMessages([]);
          setActiveConversation(null);
          void loadConversations();
        }
      } catch (err) {
        if (!controller.signal.aborted) console.error("Failed to load chat messages:", err);
      } finally {
        polling = false;
        if (!controller.signal.aborted && activeChat.current === scope) setLoadingChat(false);
      }
    };

    fetchMessages();
    const interval = setInterval(fetchMessages, 4000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [activeConvId, currentUserId, loadConversations]);

  // Scroll to bottom on new message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const selectConversation = (convId: string | null) => {
    const account = currentAccount.current;
    if (convId === activeChat.current?.conversationId || (convId !== null && !account)) return;
    activeChat.current = convId && account ? { account, conversationId: convId } : null;
    setActiveConvId(convId);
    setActiveConversation(null);
    setMessages([]);
    setLoadingChat(Boolean(convId));
    setDraft(convId ? drafts.current.get(convId) ?? EMPTY_DRAFT : EMPTY_DRAFT);
    const saved = readMarkers();
    const marker = saved?.accountId === account?.id
      ? saved?.markers.find((item) => item.conversationId === convId)
      : undefined;
    const notice = convId ? sendNotices.current.get(convId) : undefined;
    setSendNotice(notice ?? (marker ? {
      kind: "detached",
      text: "A previous send might have arrived. Its draft is no longer available for a safe retry. Check the conversation before starting a new send.",
      startedAt: marker.startedAt,
    } : null));
  };

  const noteSend = useCallback((scope: ChatScope, notice: SendNotice | null) => {
    if (currentAccount.current !== scope.account) return;
    if (notice) sendNotices.current.set(scope.conversationId, notice);
    else sendNotices.current.delete(scope.conversationId);
    if (activeChat.current?.conversationId === scope.conversationId) setSendNotice(notice);
  }, []);

  useEffect(() => {
    const scope = activeChat.current;
    const startedAt = sendNotice?.startedAt;
    if (!scope || scope.conversationId !== activeConvId || startedAt === undefined) return;
    const timer = window.setTimeout(() => {
      if (activeChat.current !== scope) return;
      uncertainSends.current.delete(scope.conversationId);
      forgetMarker(scope, startedAt);
      noteSend(scope, EXPIRED_NOTICE);
    }, insideRetryWindow(startedAt) ? startedAt + RETRY_WINDOW_MS - Date.now() : 0);
    return () => window.clearTimeout(timer);
  }, [activeConvId, noteSend, sendNotice?.startedAt]);

  const startNewChat = async (targetUserId: string) => {
    const account = currentAccount.current;
    const scope = activeChat.current;
    if (!account) return;
    try {
      const res = await fetch("/api/social/messages/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId }),
      });
      if (res.ok) {
        const data = await res.json();
        await loadConversations();
        if (currentAccount.current === account && activeChat.current === scope) {
          selectConversation(data.conversationId);
        }
      }
    } catch (err) {
      console.error("Failed to start conversation:", err);
    }
  };

  const changeDraft = (change: (current: Draft) => Draft) => {
    const scope = activeChat.current;
    if (!scope || currentAccount.current !== scope.account) return;
    const next = change(drafts.current.get(scope.conversationId) ?? EMPTY_DRAFT);
    drafts.current.set(scope.conversationId, next);
    setDraft(next);
  };

  const send = async (retry: boolean) => {
    const scope = activeChat.current;
    if (!scope || currentAccount.current !== scope.account || requestInFlight.current) return;

    const draft = drafts.current.get(scope.conversationId) ?? EMPTY_DRAFT;
    const prior = uncertainSends.current.get(scope.conversationId);
    if (retry && !prior) return;
    if (prior && !canRetry(prior)) {
      uncertainSends.current.delete(scope.conversationId);
      forgetMarker(scope, prior.startedAt);
      noteSend(scope, EXPIRED_NOTICE);
      return;
    }
    if (!retry) {
      const saved = readMarkers();
      const notice = sendNotices.current.get(scope.conversationId);
      if (prior || notice?.kind === "expired" ||
          (saved?.accountId === scope.account.id &&
            saved.markers.some((marker) => marker.conversationId === scope.conversationId))) return;
      if (!draft.content.trim()) return;
    }
    if (!prior && typeof globalThis.crypto?.randomUUID !== "function") {
      noteSend(scope, { kind: "info", text: "Secure sending is unavailable in this browser." });
      return;
    }
    const intent: SendIntent = prior ?? {
      ...scope,
      key: globalThis.crypto.randomUUID(),
      startedAt: Date.now(),
      startedMonotonic: performance.now(),
      draft,
      content: draft.content.trim(),
      replyToId: draft.reply?.id ?? null,
      uncertain: false,
    };

    const markUncertain = (detail?: string) => {
      if (currentAccount.current !== intent.account) return;
      if (!canRetry(intent)) {
        uncertainSends.current.delete(intent.conversationId);
        forgetMarker(intent, intent.startedAt);
        noteSend(intent, EXPIRED_NOTICE);
        return;
      }
      intent.uncertain = true;
      uncertainSends.current.set(intent.conversationId, intent);
      noteSend(intent, {
        kind: "retry",
        startedAt: intent.startedAt,
        text: detail
          ? `${detail} The earlier send still might have arrived. Retrying the earlier send uses its original draft.`
          : "Delivery could not be confirmed. Retry the earlier send using its original draft.",
      });
    };

    const finishSend = (notice: SendNotice | null, clearDraft: boolean) => {
      if (currentAccount.current !== intent.account) return;
      uncertainSends.current.delete(intent.conversationId);
      forgetMarker(intent, intent.startedAt);
      noteSend(intent, notice);
      if (clearDraft && drafts.current.get(intent.conversationId) === intent.draft) {
        drafts.current.delete(intent.conversationId);
        if (activeChat.current?.conversationId === intent.conversationId) setDraft(EMPTY_DRAFT);
      }
    };

    // Two submit events cannot see the same idle state before React re-renders.
    requestInFlight.current = intent;
    setSending(true);
    rememberMarker(intent);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await fetch(`/api/social/messages/${intent.conversationId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          content: intent.content,
          replyToId: intent.replyToId,
          sendKey: intent.key,
          expectedSenderId: intent.account.id,
        }),
      });
      const payload: unknown = await res.json().catch(() => null);
      if (currentAccount.current !== intent.account) return;
      const data = isRecord(payload) ? payload : {};

      if (res.ok && isChatMessage(data.message) && data.message.senderId === intent.account.id) {
        const canonical = data.message;
        finishSend(null, true);
        if (activeChat.current?.conversationId === intent.conversationId) {
          messageMutation.current += 1;
          setMessages((previous) => previous.some((message) => message.id === canonical.id)
            ? previous
            : [...previous, canonical]);
        }
        void loadConversations();
        return;
      }

      if (res.status === 410 && data.code === "SEND_MESSAGE_UNAVAILABLE") {
        finishSend({ kind: "info", text: "The earlier send was accepted, but its message is no longer available." }, true);
        return;
      }
      if (res.status === 409 && data.code === "SEND_KEY_CONFLICT") {
        finishSend({ kind: "expired", text: "This send identity was already used. Check the conversation before starting a new send." }, false);
        return;
      }

      const rejection = describeRejection(res.status, data.code);
      if (rejection && !intent.uncertain) finishSend({ kind: "info", text: rejection }, false);
      else markUncertain(rejection ?? undefined);
      if ((res.status === 401 && data.code === "SEND_UNAUTHORIZED") ||
          (res.status === 409 && data.code === "SEND_ACCOUNT_CHANGED")) void loadConversations();
    } catch {
      markUncertain();
    } finally {
      window.clearTimeout(timeout);
      if (requestInFlight.current === intent) {
        requestInFlight.current = null;
        setSending(false);
      }
    }
  };

  const sendMessage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send(false);
  };

  const startNewSend = () => {
    const scope = activeChat.current;
    if (!scope || requestInFlight.current) return;
    uncertainSends.current.delete(scope.conversationId);
    forgetMarker(scope);
    noteSend(scope, { kind: "info", text: "Ready for a new send. Check the conversation before resending the same message." });
  };

  const deleteMessage = async (messageId: string) => {
    const scope = activeChat.current;
    if (!scope) return;
    try {
      const res = await fetch(`/api/social/messages/${scope.conversationId}?messageId=${messageId}`, {
        method: "DELETE",
      });
      if (res.ok) {
        if (activeChat.current === scope) {
          messageMutation.current += 1;
          setMessages((prev) => prev.filter((m) => m.id !== messageId));
        }
        await loadConversations();
      }
    } catch (err) {
      console.error("Failed to delete message:", err);
    }
  };

  const confirmDeleteConversation = async () => {
    if (!convToDelete?.id || deletingConv) return;
    const account = currentAccount.current;
    if (!account) return;

    setDeletingConv(true);
    try {
      const res = await fetch(`/api/social/messages/${convToDelete.id}`, {
        method: "DELETE",
      });

      if (res.ok) {
        if (currentAccount.current !== account) return;
        if (activeChat.current?.conversationId === convToDelete.id) selectConversation(null);
        drafts.current.delete(convToDelete.id);
        uncertainSends.current.delete(convToDelete.id);
        sendNotices.current.delete(convToDelete.id);
        forgetMarker({ account, conversationId: convToDelete.id });
        setConvToDelete(null);
        await loadConversations();
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.error || "Failed to delete conversation");
      }
    } catch (err) {
      console.error("Failed to delete conversation:", err);
    } finally {
      setDeletingConv(false);
    }
  };

  const addEmoji = (emoji: string) => {
    changeDraft((previous) => ({ ...previous, content: previous.content + emoji }));
  };

  const mustResolveSend = sendNotice !== null && sendNotice.kind !== "info";

  if (loadingConv) {
    return (
      <div className="bg-white border border-slate-200/90 rounded-3xl p-12 text-center text-slate-500 font-bold animate-pulse shadow-xs">
        Loading private messaging hub...
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6 min-h-[520px]">
      {/* CONVERSATION SIDEBAR */}
      <div className="bg-white border border-slate-200/90 rounded-2xl p-4 flex flex-col justify-between space-y-4 shadow-xs">
        <div>
          <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Conversations ({conversations.length})
          </h3>

          <div className="space-y-1.5 overflow-y-auto max-h-[380px] pr-1">
            {conversations.map((c) => {
              const isActive = activeConvId === c.id;
              return (
                <div
                  key={c.id}
                  onClick={() => selectConversation(c.id)}
                  className={`w-full p-3 rounded-xl transition text-left flex items-center justify-between gap-3 cursor-pointer group ${
                    isActive
                      ? "bg-blue-50 border border-blue-200 text-blue-900 font-bold"
                      : "bg-slate-50 hover:bg-slate-100/90 border border-slate-200/70 text-slate-700"
                  }`}
                >
                  <div className="flex items-center gap-2.5 overflow-hidden flex-1">
                    <div className="w-8 h-8 rounded-full bg-blue-100 border border-blue-200 flex items-center justify-center font-bold text-blue-700 text-xs uppercase shrink-0">
                      {c.otherUser?.name ? c.otherUser.name[0] : "C"}
                    </div>
                    <div className="overflow-hidden flex-1">
                      <p className="text-xs font-bold text-slate-900 truncate">{c.otherUser?.name || "Classmate"}</p>
                      <p className="text-[10px] text-slate-500 truncate">
                        {c.lastMessage ? c.lastMessage.content : "Start chatting..."}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {c.unreadCount > 0 && (
                      <span className="w-5 h-5 rounded-full bg-blue-600 text-white text-[10px] font-black flex items-center justify-center shrink-0">
                        {c.unreadCount}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConvToDelete({ id: c.id, name: c.otherUser?.name || "Classmate" });
                      }}
                      className="opacity-0 group-hover:opacity-100 p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition cursor-pointer text-xs"
                      title="Delete Conversation"
                    >
                      🗑️
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* CONNECTED CLASSMATES DIRECT LAUNCH */}
        {classmates.length > 0 && (
          <div className="pt-3 border-t border-slate-100">
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-2">
              Start Chat with Classmate
            </span>
            <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
              {classmates.map((c) => (
                <button
                  key={c.user.id}
                  onClick={() => startNewChat(c.user.id)}
                  className="p-2 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl flex items-center gap-1.5 transition text-xs text-slate-700 shrink-0 cursor-pointer"
                >
                  <span className="w-5 h-5 rounded-full bg-blue-100 flex items-center justify-center text-[10px] font-bold text-blue-700">
                    {c.user.name ? c.user.name[0] : "U"}
                  </span>
                  <span className="truncate max-w-[80px]">{c.user.name || "User"}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ACTIVE CHAT AREA */}
      <div className="md:col-span-2 bg-white border border-slate-200/90 rounded-2xl flex flex-col justify-between overflow-hidden shadow-xs">
        {activeConvId && activeConversation ? (
          <>
            {/* CHAT HEADER */}
            <div className="p-4 bg-slate-50/90 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-blue-100 border border-blue-200 flex items-center justify-center font-bold text-blue-700 text-xs uppercase">
                  {activeConversation.name ? activeConversation.name[0] : "C"}
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{activeConversation.name}</h4>
                  <span className="text-[10px] text-emerald-600 block font-semibold">● Online Classmate</span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setConvToDelete({
                      id: activeConvId,
                      name: activeConversation.name || "Classmate",
                    })
                  }
                  className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1"
                  title="Delete Conversation"
                >
                  <span>🗑️</span>
                  <span>Delete Chat</span>
                </button>
                <button
                  onClick={() => selectConversation(null)}
                  className="text-xs text-slate-500 hover:text-slate-900 px-2.5 py-1.5 rounded-xl hover:bg-slate-100 transition cursor-pointer"
                >
                  ✕ Close
                </button>
              </div>
            </div>

            {/* MESSAGES FEED */}
            <div className="p-4 flex-1 overflow-y-auto max-h-[360px] space-y-3">
              {loadingChat ? (
                <div className="text-center py-12 text-xs text-slate-400 font-bold animate-pulse">
                  Loading conversation history...
                </div>
              ) : messages.length === 0 ? (
                <div className="text-center py-12 text-slate-500 space-y-2">
                  <span className="text-3xl block">👋</span>
                  <p className="text-xs font-bold text-slate-700">No messages yet</p>
                  <p className="text-[10px] text-slate-500">Send a greeting to start reviewing together!</p>
                </div>
              ) : (
                messages.map((m) => {
                  const isMine = m.senderId === currentUserId;
                  return (
                    <div
                      key={m.id}
                      className={`flex flex-col ${isMine ? "items-end" : "items-start"} group space-y-1`}
                    >
                      {m.replyTo && (
                        <div className="text-[10px] bg-slate-100 px-2.5 py-1 rounded-lg border border-slate-200 text-slate-600 max-w-xs truncate">
                          ↩ Reply to: {m.replyTo.content}
                        </div>
                      )}

                      <div className="flex items-center gap-2 max-w-[80%]">
                        {isMine && (
                          <button
                            onClick={() => deleteMessage(m.id)}
                            className="opacity-0 group-hover:opacity-100 text-[10px] text-slate-400 hover:text-rose-600 transition cursor-pointer"
                            title="Delete message"
                          >
                            🗑️
                          </button>
                        )}

                        <div
                          onClick={() => changeDraft((previous) => ({
                            ...previous,
                            reply: { id: m.id, content: m.content, senderId: m.senderId },
                          }))}
                          className={`p-3 rounded-2xl text-xs leading-relaxed cursor-pointer transition ${
                            isMine
                              ? "bg-blue-600 text-white rounded-br-none shadow-xs"
                              : "bg-slate-100 text-slate-900 rounded-bl-none border border-slate-200/80"
                          }`}
                        >
                          <p>{m.content}</p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 text-[9px] text-slate-400 px-1">
                        <span>{new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        {isMine && (
                          <span className={m.state === "READ" ? "text-emerald-600 font-bold" : "text-slate-400"}>
                            {m.state === "READ" ? "✓✓ Read" : m.state === "DELIVERED" ? "✓✓ Delivered" : "✓ Sent"}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* REPLY BANNER */}
            {replyingTo && (
              <div className="px-4 py-2 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-700">
                <span className="truncate">Replying to: <i>&quot;{replyingTo.content}&quot;</i></span>
                <button
                  onClick={() => changeDraft((previous) => ({ ...previous, reply: null }))}
                  className="text-slate-400 hover:text-slate-900 ml-2 text-xs cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}

            {/* EMOJI BAR & INPUT AREA */}
            <div className="p-3 bg-slate-50/90 border-t border-slate-200 space-y-2">
              {sendNotice && (
                <div className="space-y-1 text-xs text-slate-700">
                  <p role="status" aria-live="polite">{sendNotice.text}</p>
                  {mustResolveSend && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      {sendNotice.kind === "retry" && (
                        <button type="button" onClick={() => void send(true)} disabled={sending}
                          className="font-semibold text-blue-700 underline disabled:opacity-50">
                          Retry earlier send
                        </button>
                      )}
                      <button type="button" onClick={startNewSend} disabled={sending}
                        className="font-semibold text-slate-700 underline disabled:opacity-50">
                        Start a new send
                      </button>
                    </div>
                  )}
                </div>
              )}
              <div className="flex gap-1 overflow-x-auto pb-1 scrollbar-none">
                {quickEmojis.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => addEmoji(emoji)}
                    className="px-2 py-1 bg-white hover:bg-slate-100 border border-slate-200/80 rounded-lg text-xs transition cursor-pointer shrink-0"
                  >
                    {emoji}
                  </button>
                ))}
              </div>

              <form onSubmit={sendMessage} className="flex gap-2">
                <input
                  type="text"
                  placeholder="Type a message or explanation..."
                  value={newMessage}
                  onChange={(e) => {
                    const content = e.target.value;
                    changeDraft((previous) => ({ ...previous, content }));
                  }}
                  className="px-3.5 py-2.5 bg-white border border-slate-200 rounded-xl text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500 flex-1"
                />
                <button
                  type="submit"
                  disabled={sending || mustResolveSend || !currentUserId || !newMessage.trim()}
                  className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs rounded-xl transition cursor-pointer disabled:opacity-50 shrink-0 shadow-xs"
                >
                  {sending ? "Sending..." : "Send"}
                </button>
              </form>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
            <span className="text-4xl block">💬</span>
            <h4 className="text-sm font-bold text-slate-900">Select a Conversation</h4>
            <p className="text-xs text-slate-500 max-w-xs leading-relaxed">
              Choose a connected classmate from the sidebar to discuss Civil Service exam questions and review notes.
            </p>
          </div>
        )}
      </div>
      {/* DELETE CONVERSATION CONFIRMATION MODAL */}
      <DeleteConversationModal
        isOpen={!!convToDelete}
        classmateName={convToDelete?.name || ""}
        isDeleting={deletingConv}
        onConfirm={confirmDeleteConversation}
        onCancel={() => setConvToDelete(null)}
      />
    </div>
  );
}
