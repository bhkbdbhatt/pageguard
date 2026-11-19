"use client";

import { useState, useRef, useEffect } from "react";
import { createJourney, type JourneyInput, type Journey } from "../lib/api";
import { Icon } from "./icons";
import { useApp } from "./AppShell";
import { useRouter } from "next/navigation";

interface Message {
  role: "user" | "assistant";
  content: string;
  suggestedJourney?: {
    name: string;
    baseUrl: string;
    steps: Array<{
      order: number;
      action: "navigate" | "click" | "fill" | "type" | "wait";
      value?: string;
      selector?: string;
      expect?: Record<string, unknown>;
    }>;
  };
}

export default function ChatbotWidget() {
  const { project } = useApp();
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([
    {
      role: "assistant",
      content: "Hello! I'm your Pageguard AI Assistant. Ask me anything about your tags, consent rules, or ask me to **create a journey** (e.g. \"Create a checkout journey that goes to /checkout and checks for GA4 purchase event\").",
    },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [creatingId, setCreatingId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isOpen]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || loading) return;

    setInput("");
    const nextMessages: Message[] = [...messages, { role: "user", content: text }];
    setMessages(nextMessages);
    setLoading(true);

    try {
      const res = await fetch("/api/v1/chatbot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: nextMessages.map((m) => ({ role: m.role, content: m.content })),
          projectId: project?.id,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `Error ${res.status}`);
      }
      const data = await res.json();
      setMessages([
        ...nextMessages,
        {
          role: "assistant",
          content: data.reply,
          suggestedJourney: data.suggestedJourney ?? undefined,
        },
      ]);
    } catch (err) {
      setMessages([
        ...nextMessages,
        {
          role: "assistant",
          content: `Sorry, I encountered an error: ${(err as Error).message}`,
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  async function handleCreateJourney(sug: NonNullable<Message["suggestedJourney"]>) {
    if (!project) return;
    setCreatingId(sug.name);
    try {
      const input: JourneyInput = {
        projectId: project.id,
        name: sug.name,
        baseUrl: sug.baseUrl,
        enabled: true,
        steps: sug.steps.map((st, idx) => ({
          order: st.order || idx + 1,
          action: st.action,
          value: st.value,
          selector: st.selector,
          expect: st.expect,
        })),
      };
      await createJourney(input);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: `Successfully created journey "**${sug.name}**"! You can view and run it in the Journeys tab.`,
        },
      ]);
      router.refresh();
    } catch (err) {
      alert(`Failed to create journey: ${(err as Error).message}`);
    } finally {
      setCreatingId(null);
    }
  }

  return (
    <div className="fixed bottom-5 right-5 z-50">
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          className="flex items-center gap-2.5 rounded-full bg-indigo-600 px-5 py-3 text-xs font-bold text-white shadow-2xl shadow-indigo-950/80 transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-400"
          title="Open Pageguard AI Assistant"
        >
          <Icon name="code" className="h-4 w-4" />
          <span>Ask Pageguard AI</span>
        </button>
      )}

      {isOpen && (
        <div className="flex h-[520px] w-[380px] flex-col rounded-2xl border border-slate-700 bg-slate-950 shadow-2xl sm:w-[420px]">
          <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/90 px-4 py-3 rounded-t-2xl">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white">
                <Icon name="shield" className="h-3.5 w-3.5" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-white">Pageguard AI Assistant</h3>
                <p className="text-[10px] text-slate-400">Governance & Journey Builder</p>
              </div>
            </div>
            <button
              onClick={() => setIsOpen(false)}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              aria-label="Close chat"
            >
              ✕
            </button>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
            {messages.map((m, idx) => (
              <div key={idx} className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}>
                <div
                  className={`max-w-[88%]} rounded-xl px-3 py-2.5 leading-relaxed ${
                    m.role === "user"
                      ? "bg-indigo-600 text-white"
                      : "border border-slate-800 bg-slate-900 text-slate-200"
                  }`}
                >
                  <div className="whitespace-pre-wrap">{m.content}</div>

                  {m.suggestedJourney && (
                    <div className="mt-3 rounded-lg border border-indigo-800/60 bg-indigo-950/50 p-3">
                      <div className="text-[11px] font-bold text-indigo-300">Suggested Journey: {m.suggestedJourney.name}</div>
                      <div className="mt-1 text-[10px] text-slate-400">Base URL: {m.suggestedJourney.baseUrl}</div>
                      <div className="mt-2 text-[10px] text-slate-300">Steps: {m.suggestedJourney.steps.length} steps</div>
                      <button
                        onClick={() => handleCreateJourney(m.suggestedJourney!)}
                        disabled={creatingId === m.suggestedJourney.name || !project}
                        className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3 py-2 font-bold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                      >
                        <Icon name="play" className="h-3.5 w-3.5" />
                        {creatingId === m.suggestedJourney.name ? "Creating..." : "Create Journey in Pageguard"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {loading && (
              <div className="flex items-center gap-2 text-slate-400">
                <span className="h-2 w-2 animate-bounce rounded-full bg-indigo-400" />
                <span className="h-2 w-2 animate-bounce rounded-full bg-indigo-400 [animation-delay:0.2s]" />
                <span className="h-2 w-2 animate-bounce rounded-full bg-indigo-400 [animation-delay:0.4s]" />
                <span className="text-[11px]">Thinking & generating…</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <form onSubmit={handleSubmit} className="border-t border-slate-800 bg-slate-900/60 p-3 flex gap-2 rounded-b-2xl">
            <input
              type="text"
              placeholder="Ask a question or request a journey..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              className="input flex-1 text-xs"
            />
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="btn-primary px-3.5 py-2 text-xs disabled:opacity-50"
            >
              Send
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
