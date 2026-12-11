"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

type DocumentItem = {
  id: string;
  name: string;
  version: {
    version: number;
    status: "processing" | "ready" | "failed";
    error: string | null;
    summary: string | null;
  } | null;
};

type Conversation = {
  id: string;
  title: string | null;
};

type Citation = {
  n: number;
  doc?: string;
  page?: number;
  content?: string;
  deleted?: boolean;
};

type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: Citation[];
};

type StreamEvent = {
  event: string;
  data: unknown;
};

const REFUSAL = "I couldn't find this in your documents.";

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const result = (await response.json()) as { error?: string };
    return result.error || fallback;
  } catch {
    return fallback;
  }
}

function Icon({
  name,
  className = "h-4 w-4",
}: {
  name: "upload" | "plus" | "trash" | "chevron" | "close" | "send" | "file";
  className?: string;
}) {
  const paths: Record<typeof name, React.ReactNode> = {
    upload: <><path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M20 16.5v3A1.5 1.5 0 0 1 18.5 21h-13A1.5 1.5 0 0 1 4 19.5v-3" /></>,
    plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
    trash: <><path d="M4 7h16" /><path d="M10 11v6" /><path d="M14 11v6" /><path d="m5 7 1 13h12l1-13" /><path d="M9 7V4h6v3" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
    close: <><path d="m18 6-12 12" /><path d="m6 6 12 12" /></>,
    send: <><path d="m22 2-7 20-4-9-9-4Z" /><path d="M22 2 11 13" /></>,
    file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8M8 17h8" /></>,
  };
  return (
    <svg aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24">
      {paths[name]}
    </svg>
  );
}

function parseEvent(block: string): StreamEvent | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trim());
  }
  if (!data.length) return null;
  return { event, data: JSON.parse(data.join("\n")) as unknown };
}

export default function AppPage() {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const replaceDocumentId = useRef<string | null>(null);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [activeConversation, setActiveConversation] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [expandedDocument, setExpandedDocument] = useState<string | null>(null);
  const [selectedCitation, setSelectedCitation] = useState<Citation | null>(null);
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);

  const showError = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 5000);
  }, []);

  const loadDocuments = useCallback(async () => {
    const response = await fetch("/api/documents");
    if (response.status === 401) {
      router.replace("/login");
      return;
    }
    if (!response.ok) throw new Error(await responseError(response, "Unable to load documents."));
    const result = (await response.json()) as { documents: DocumentItem[] };
    setDocuments(result.documents);
  }, [router]);

  const loadConversations = useCallback(async () => {
    const response = await fetch("/api/conversations");
    if (response.status === 401) {
      router.replace("/login");
      return;
    }
    if (!response.ok) throw new Error(await responseError(response, "Unable to load conversations."));
    const result = (await response.json()) as { conversations: Conversation[] };
    setConversations(result.conversations);
  }, [router]);

  useEffect(() => {
    let active = true;
    Promise.all([loadDocuments(), loadConversations(), fetch("/api/auth/me")])
      .then(async ([, , accountResponse]) => {
        if (accountResponse.status === 401) {
          router.replace("/login");
          return;
        }
        if (!accountResponse.ok) {
          throw new Error(await responseError(accountResponse, "Unable to load your account."));
        }
      })
      .catch((error: unknown) => {
        if (active) showError(error instanceof Error ? error.message : "Unable to load the app.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadConversations, loadDocuments, router, showError]);

  useEffect(() => {
    if (!documents.some((document) => document.version?.status === "processing")) return;
    const interval = window.setInterval(() => {
      loadDocuments().catch((error: unknown) => {
        showError(error instanceof Error ? error.message : "Unable to refresh documents.");
      });
    }, 3000);
    return () => window.clearInterval(interval);
  }, [documents, loadDocuments, showError]);

  async function selectConversation(id: string) {
    setActiveConversation(id);
    setSelectedCitation(null);
    try {
      const response = await fetch(`/api/conversations/${id}`);
      if (!response.ok) throw new Error(await responseError(response, "Unable to load conversation."));
      const result = (await response.json()) as { messages: Message[] };
      setMessages(result.messages);
    } catch (error) {
      showError(error instanceof Error ? error.message : "Unable to load conversation.");
    }
  }

  function newChat() {
    setActiveConversation(null);
    setMessages([]);
    setSelectedCitation(null);
    setQuestion("");
    textarea.current?.focus();
  }

  async function uploadFile(file: File) {
    const body = new FormData();
    body.append("file", file);
    if (replaceDocumentId.current) body.append("replaceDocumentId", replaceDocumentId.current);
    try {
      const response = await fetch("/api/documents", { method: "POST", body });
      if (!response.ok) throw new Error(await responseError(response, "Unable to upload document."));
      await loadDocuments();
    } catch (error) {
      showError(error instanceof Error ? error.message : "Unable to upload document.");
    } finally {
      replaceDocumentId.current = null;
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function openUpload(documentId: string | null) {
    replaceDocumentId.current = documentId;
    fileInput.current?.click();
  }

  async function deleteDocument(document: DocumentItem) {
    if (!window.confirm(`Permanently delete "${document.name}" and all of its versions? This cannot be undone.`)) return;
    try {
      const response = await fetch(`/api/documents/${document.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await responseError(response, "Unable to delete document."));
      setDocuments((current) => current.filter((item) => item.id !== document.id));
      setExpandedDocument(null);
    } catch (error) {
      showError(error instanceof Error ? error.message : "Unable to delete document.");
    }
  }

  async function deleteConversation(conversation: Conversation) {
    if (!window.confirm(`Delete "${conversation.title || "this conversation"}"? This cannot be undone.`)) return;
    try {
      const response = await fetch(`/api/conversations/${conversation.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await responseError(response, "Unable to delete conversation."));
      setConversations((current) => current.filter((item) => item.id !== conversation.id));
      if (activeConversation === conversation.id) newChat();
    } catch (error) {
      showError(error instanceof Error ? error.message : "Unable to delete conversation.");
    }
  }

  async function submitQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = question.trim();
    if (!prompt || streaming) return;

    setQuestion("");
    setStreaming(true);
    setSelectedCitation(null);
    const assistantId = crypto.randomUUID();
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: "user", content: prompt, citations: [] },
      { id: assistantId, role: "assistant", content: "", citations: [] },
    ]);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(activeConversation ? { conversationId: activeConversation } : {}),
          question: prompt,
        }),
      });
      if (!response.ok) throw new Error(await responseError(response, "Unable to send your message."));
      if (!response.body) throw new Error("The response stream is unavailable.");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let conversationId = activeConversation;
      const updateAssistant = (update: (message: Message) => Message) => {
        setMessages((current) => current.map((message) => message.id === assistantId ? update(message) : message));
      };
      const handleEvent = (streamEvent: StreamEvent) => {
        if (streamEvent.event === "token") {
          const token = (streamEvent.data as { token?: string }).token;
          if (typeof token === "string") updateAssistant((message) => ({ ...message, content: message.content + token }));
        } else if (streamEvent.event === "replace") {
          const text = (streamEvent.data as { text?: string }).text;
          if (typeof text === "string") updateAssistant((message) => ({ ...message, content: text }));
        } else if (streamEvent.event === "sources") {
          const citations = streamEvent.data as Citation[];
          updateAssistant((message) => ({ ...message, citations }));
        } else if (streamEvent.event === "done") {
          conversationId = (streamEvent.data as { conversationId?: string }).conversationId ?? conversationId;
        } else if (streamEvent.event === "error") {
          throw new Error((streamEvent.data as { error?: string }).error || "The response stream failed.");
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const parsed = parseEvent(block);
          if (parsed) handleEvent(parsed);
        }
        if (done) break;
      }
      if (buffer.trim()) {
        const parsed = parseEvent(buffer);
        if (parsed) handleEvent(parsed);
      }
      if (conversationId && conversationId !== activeConversation) {
        setActiveConversation(conversationId);
        await loadConversations();
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : "Unable to send your message.");
      setMessages((current) => current.filter((message) => message.id !== assistantId));
    } finally {
      setStreaming(false);
      textarea.current?.focus();
    }
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  function renderAnswer(message: Message) {
    const markers = message.content.split(/(\[\d+\])/g);
    return markers.map((part, index) => {
      const match = /^\[(\d+)\]$/.exec(part);
      if (!match) return <span key={index}>{part}</span>;
      const citation = message.citations.find((item) => item.n === Number(match[1]));
      if (citation?.deleted) {
        return <span key={index} className="mx-0.5 inline-flex rounded-md bg-slate-100 px-1.5 py-0.5 text-xs text-slate-500">Source deleted</span>;
      }
      return (
        <button
          key={index}
          className="mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-blue-100 px-1.5 align-middle text-[11px] font-semibold text-blue-800 transition hover:bg-blue-200"
          onClick={() => citation && setSelectedCitation(citation)}
          type="button"
        >
          {part}
        </button>
      );
    });
  }

  return (
    <main className="flex h-screen min-h-[560px] overflow-hidden bg-white text-slate-800">
      <aside className="flex w-[300px] shrink-0 flex-col border-r border-slate-200 bg-slate-50">
        <div className="flex h-[68px] items-center gap-3 border-b border-slate-200 px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-700 text-white">
            <Icon name="file" className="h-[17px] w-[17px]" />
          </div>
          <div>
            <h1 className="text-sm font-semibold tracking-tight text-slate-900">Document Chat</h1>
            <p className="text-[11px] text-slate-500">Your private library</p>
          </div>
        </div>

        <section className="min-h-0 flex-1 overflow-y-auto px-3 py-5">
          <div className="mb-3 flex items-center justify-between px-2">
            <h2 className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">Documents</h2>
            <button
              aria-label="Upload document"
              className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
              onClick={() => openUpload(null)}
              type="button"
            >
              <Icon name="upload" className="h-3.5 w-3.5" />
              Upload
            </button>
          </div>
          <input
            ref={fileInput}
            accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
            className="hidden"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void uploadFile(file);
            }}
            type="file"
          />
          {documents.length === 0 && !loading ? (
            <div className="rounded-lg px-2 py-3 text-xs leading-5 text-slate-500">Upload a document to get started</div>
          ) : (
            <div className="space-y-1">
              {documents.map((document) => {
                const expanded = expandedDocument === document.id;
                return (
                  <div key={document.id} className="group rounded-lg">
                    <div className="flex items-start">
                      <button
                        className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-2 text-left transition hover:bg-white"
                        onClick={() => setExpandedDocument(expanded ? null : document.id)}
                        type="button"
                      >
                        <Icon name="chevron" className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition ${expanded ? "rotate-90" : ""}`} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-slate-700" title={document.name}>{document.name}</span>
                          <span className="mt-1 flex items-center gap-1.5">
                            {document.version && <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">v{document.version.version}</span>}
                            {document.version?.status === "processing" && (
                              <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-500">
                                <span className="h-2.5 w-2.5 animate-spin rounded-full border border-slate-300 border-t-blue-600" /> Processing
                              </span>
                            )}
                            {document.version?.status === "ready" && <span className="text-[10px] text-emerald-700">Ready</span>}
                            {document.version?.status === "failed" && <span className="text-[10px] font-medium text-red-600">Failed</span>}
                          </span>
                        </span>
                      </button>
                    </div>
                    {document.version?.status === "failed" && document.version.error && (
                      <p className="ml-7 mr-2 pb-2 text-[11px] leading-4 text-red-600">{document.version.error}</p>
                    )}
                    {expanded && (
                      <div className="ml-7 mr-2 pb-2">
                        {document.version?.summary && <p className="pb-2 text-[11px] leading-4 text-slate-500">{document.version.summary}</p>}
                        <div className="flex flex-wrap gap-x-3 gap-y-1">
                          <button aria-label={`Upload new version of ${document.name}`} className="inline-flex items-center gap-1 text-[10px] font-medium text-blue-700 hover:text-blue-900" onClick={() => openUpload(document.id)} type="button">
                            <Icon name="upload" className="h-3 w-3" />
                            Upload new version
                          </button>
                          <button aria-label={`Delete ${document.name}`} className="inline-flex items-center gap-1 text-[10px] font-medium text-red-600 hover:text-red-800" onClick={() => void deleteDocument(document)} type="button">
                            <Icon name="trash" className="h-3 w-3" />
                            Delete
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="mb-3 mt-8 flex items-center justify-between px-2">
            <h2 className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">Conversations</h2>
            <button
              aria-label="New chat"
              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-200 hover:text-slate-900"
              onClick={newChat}
              type="button"
            >
              <Icon name="plus" />
            </button>
          </div>
          <div className="space-y-1">
            {conversations.map((conversation) => (
              <div key={conversation.id} className={`group flex items-center rounded-lg ${activeConversation === conversation.id ? "bg-white shadow-sm shadow-slate-200/70" : "hover:bg-white"}`}>
                <button className="min-w-0 flex-1 truncate px-3 py-2 text-left text-[13px] text-slate-700" onClick={() => void selectConversation(conversation.id)} type="button">
                  {conversation.title || "Untitled conversation"}
                </button>
                <button aria-label={`Delete conversation ${conversation.title || ""}`} className="mr-1 rounded p-1.5 text-slate-400 opacity-0 hover:bg-slate-100 hover:text-red-600 group-hover:opacity-100 focus:opacity-100" onClick={() => void deleteConversation(conversation)} type="button">
                  <Icon name="trash" className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </section>

        <div className="border-t border-slate-200 p-3">
          <button
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs font-medium text-slate-600 transition hover:border-slate-300 hover:text-slate-900"
            onClick={async () => {
              try {
                const response = await fetch("/api/auth/logout", { method: "POST" });
                if (!response.ok) throw new Error(await responseError(response, "Unable to sign out."));
                router.replace("/login");
              } catch (error) {
                showError(error instanceof Error ? error.message : "Unable to sign out.");
              }
            }}
            type="button"
          >
            Log out
          </button>
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-[68px] shrink-0 items-center justify-between border-b border-slate-200 px-7">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">{activeConversation ? conversations.find((item) => item.id === activeConversation)?.title || "Conversation" : "New conversation"}</h2>
            <p className="mt-0.5 text-xs text-slate-500">Answers grounded in your documents</p>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex-1 overflow-y-auto px-5 py-8">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
                {messages.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center px-6 py-24 text-center">
                    <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50 text-blue-700">
                      <Icon name="file" className="h-6 w-6" />
                    </div>
                    <h3 className="text-base font-semibold text-slate-900">Ask your documents</h3>
                    <p className="mt-2 max-w-sm text-sm leading-6 text-slate-500">
                      {documents.length === 0 ? "Upload a document to get started" : "Ask a question and get an answer with sources from your documents."}
                    </p>
                  </div>
                ) : messages.map((message) => {
                  const isRefusal = message.role === "assistant" && message.content.trim() === REFUSAL;
                  return (
                    <article key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                      <div className={`max-w-[85%] ${message.role === "user" ? "rounded-2xl rounded-br-md bg-blue-700 px-4 py-3 text-white" : isRefusal ? "rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-slate-500" : "px-1 py-2 text-slate-800"}`}>
                        {isRefusal && <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-400">Not found in your documents</p>}
                        <p className="whitespace-pre-wrap text-sm leading-7">
                          {message.role === "assistant" ? renderAnswer(message) : message.content}
                          {message.role === "assistant" && streaming && message.id === messages[messages.length - 1]?.id && <span className="ml-1 inline-block h-4 w-1 animate-pulse bg-blue-500 align-middle" />}
                        </p>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>

            <form className="shrink-0 px-5 pb-5 pt-2" onSubmit={(event) => void submitQuestion(event)}>
              <div className="mx-auto flex max-w-3xl items-end gap-3 rounded-xl border border-slate-300 bg-white px-4 py-3 shadow-sm transition focus-within:border-blue-400 focus-within:ring-4 focus-within:ring-blue-50">
                <textarea
                  ref={textarea}
                  className="max-h-40 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-sm leading-6 text-slate-800 outline-none placeholder:text-slate-400"
                  disabled={streaming}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                  placeholder="Ask a question about your documents..."
                  rows={1}
                  value={question}
                />
                <button aria-label="Send message" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-700 text-white transition hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400" disabled={streaming || !question.trim()} type="submit">
                  <Icon name="send" className="h-4 w-4" />
                </button>
              </div>
              <p className="mx-auto mt-2 max-w-3xl text-[10px] text-slate-400">Answers are based only on the sources shown.</p>
            </form>
          </div>

          {selectedCitation && (
            <aside className="w-[320px] shrink-0 overflow-y-auto border-l border-slate-200 bg-slate-50 p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">Source</p>
                  <h3 className="mt-2 break-words text-sm font-semibold text-slate-900">{selectedCitation.doc}</h3>
                  <p className="mt-1 text-xs text-slate-500">Page {selectedCitation.page}</p>
                </div>
                <button aria-label="Close source panel" className="rounded-md p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900" onClick={() => setSelectedCitation(null)} type="button">
                  <Icon name="close" />
                </button>
              </div>
              <div className="mt-5 rounded-lg border border-slate-200 bg-white p-3">
                <p className="whitespace-pre-wrap text-xs leading-6 text-slate-700">{selectedCitation.content}</p>
              </div>
            </aside>
          )}
        </div>
      </section>

      {toast && (
        <div aria-live="assertive" className="fixed bottom-5 right-5 z-50 max-w-sm rounded-lg border border-red-200 bg-white px-4 py-3 text-sm text-red-700 shadow-lg">
          {toast}
          <button aria-label="Dismiss error" className="ml-3 text-red-500 hover:text-red-800" onClick={() => setToast("")} type="button">
            <Icon name="close" className="inline h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </main>
  );
}
