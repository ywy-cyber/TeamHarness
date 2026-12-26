"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, CornerDownLeft, X } from "lucide-react";
import { replyText, type MessageReply } from "@/lib/message-reply";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { mergeAgentIds } from "@/lib/harness-api";

const QUICK_COMMANDS = [
  { name: "/goal", arguments: "@A @B 目标文本 · 每行一个目标" },
  { name: "/compact", arguments: "@A, @B · 压缩指定成员的上下文" },
  { name: "/goal list", arguments: "" },
  { name: "/goal pause", arguments: "G-0001" },
  { name: "/goal resume", arguments: "G-0001" },
  { name: "/goal cancel", arguments: "G-0001" },
  { name: "/add_agent", arguments: "@C" },
  { name: "/remove_agent", arguments: "@C" },
  { name: "/list_agent", arguments: "" },
  { name: "/commander_permission", arguments: "@A @B · 增授指挥官权限，不带参数查看" },
  { name: "/commander_permission revoke", arguments: "@A · 撤销指定成员权限" },
  { name: "/permissions", arguments: "· 管理当前会话的权限档位" },
  { name: "/stop", arguments: "" },
  { name: "/help", arguments: "" },
];

export type ComposerDraft = {text: string; reply: MessageReply | null; sending: boolean};

export function Composer({
  onSend,
  draft,
  updateDraft,
  disabled,
  participants,
  presets,
  libraryAgents = [],
}: {
  onSend: (text: string, requestId?: string) => Promise<boolean>;
  draft: ComposerDraft;
  updateDraft: (update: (previous: ComposerDraft) => ComposerDraft) => void;
  disabled?: boolean;
  participants: string[];
  presets: string[];
  /** Agent 版本库里的 agent id（`versions[].id` 去重）；读不到时留空即可。 */
  libraryAgents?: string[];
}) {
  const {text, reply, sending} = draft;
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [caret, setCaret] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const menuId = useId();
  useEffect(() => {
    if (reply) input.current?.focus();
  }, [reply]);
  const prefix = reply ? "" : text.trimStart();
  const mention = /(?:^|[\s,，;；])@([A-Za-z0-9_\-\u4e00-\u9fa5]*)$/.exec(text.slice(0, caret));
  const mentionStart = mention ? caret - mention[1].length - 1 : caret;
  const mentionEnd = caret + (text.slice(caret).match(/^[A-Za-z0-9_\-\u4e00-\u9fa5]*/)?.[0].length ?? 0);
  const adding = /^\/add_agent\s/i.test(prefix);
  // Agent 候选合并去重后再排除已在会话里的成员；库外名字提交时会被后端拒绝。
  const candidates = adding
    ? mergeAgentIds(presets, libraryAgents).filter((agent) => !participants.includes(agent))
    : prefix.startsWith("/") ? participants : ["all", ...participants.filter((agent) => agent.toLowerCase() !== "all")];
  const lineStart = text.slice(0, caret).lastIndexOf("\n") + 1;
  const line = text.slice(lineStart, caret).trimStart().toLowerCase();
  const batch = lineStart > 0 && /^\/goal\s/i.test(prefix);
  const matches = mention
    ? candidates
        .filter((agent) => agent.toLowerCase().startsWith(mention[1].toLowerCase()))
        .map((agent) => ({ name: `@${agent}`, arguments: agent === "all" && !prefix.startsWith("/") ? "全体 Agent" : "" }))
    : !reply && /^\/(?:[a-z_]*|goal [a-z]+)$/.test(line) && caret === text.length && (!lineStart || batch)
      ? QUICK_COMMANDS.filter((command) => command.name.startsWith(line) && (!batch || command.name === "/goal"))
      : [];
  const compactTargetComplete = /^\/compact\s/i.test(prefix) && caret === text.length &&
    mention && participants.includes(mention[1]);
  const menuOpen = focused && !composing && !dismissed && !disabled && !sending && !compactTargetComplete && matches.length > 0;
  const selectedIndex = activeIndex < matches.length ? activeIndex : 0;
  const activeId = menuOpen ? `${menuId}-${selectedIndex}` : undefined;

  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    if (!text.trim() || disabled || sending || submitting.current) return;
    const value = reply ? replyText(reply, text) : text.trim();
    if (reply && value.length > 20000) {
      toast.error("引用和回复合计超过 20000 字符，请缩短回复或取消引用。");
      return;
    }
    if (reply?.restricted && !window.confirm("引用的私信或点对点原文将随回复发送到群聊，所有成员均可见。继续发送？")) return;
    if (/^\/compact\s+@/i.test(value)) {
      editDraft("");
      setCaret(0);
      setDismissed(true);
      void onSend(value);
      return;
    }
    const submitted = {...draft, sending: true};
    submitting.current = true;
    updateDraft(() => submitted);
    let accepted = false;
    try {
      accepted = await onSend(value);
    } finally {
      submitting.current = false;
      const clear = accepted;
      updateDraft(previous => !previous.sending ? previous : clear && previous === submitted
        ? {text: "", reply: null, sending: false}
        : {...previous, sending: false});
    }
  }

  function editDraft(next: string) {
    updateDraft(previous => next === previous.text ? previous : {...previous, text: next});
  }

  function complete(command: (typeof QUICK_COMMANDS)[number]) {
    const tail = text.slice(mentionEnd);
    const insertion = mention
      ? `${text.slice(0, mentionStart)}${command.name}${/^\s/.test(tail) ? "" : " "}`
      : `${text.slice(0, lineStart)}${command.name}${command.arguments ? " " : ""}`;
    setDismissed(true);
    editDraft(insertion + (mention ? tail : ""));
    setCaret(insertion.length);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(insertion.length, insertion.length);
    });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (menuOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((selectedIndex + direction + matches.length) % matches.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        event.preventDefault();
        complete(matches[selectedIndex]);
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <form onSubmit={submit} className="terminal-gutter border-t border-border bg-background py-3">
      <div>
        <div className="relative rounded-md border border-border bg-card p-2 transition-colors focus-within:border-primary/60">
          {reply && <div className="mb-2 flex items-start gap-2 rounded border-l-2 border-primary bg-muted/60 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <strong>{reply.agent ? `@${reply.agent}` : reply.source} · ref: {reply.id}</strong>
              {reply.restricted && <span className="ml-2 text-amber-600 dark:text-amber-300">引用将公开到群聊</span>}
              <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-muted-foreground wrap-anywhere">{reply.content}</p>
            </div>
            <button type="button" aria-label="取消引用" className="cursor-pointer rounded p-1 hover:bg-muted"
              onClick={() => updateDraft(previous => ({...previous, reply: null}))}>
              <X className="size-4" />
            </button>
          </div>}
          {menuOpen && (
            <div className="absolute inset-x-0 bottom-full z-20 mb-2 max-w-md rounded-md border border-border bg-card font-mono shadow-lg">
              <div id={`${menuId}-hint`} className="border-b border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
                ↑↓ 导航 · Enter / Tab 补全 · Esc 关闭
              </div>
              <div id={menuId} role="listbox" aria-label={mention ? "可选 Agent" : "斜杠命令"} className="max-h-[35dvh] overflow-y-auto p-1">
                {matches.map((command, index) => (
                  <button
                    key={command.name}
                    ref={index === selectedIndex ? activeOption : undefined}
                    id={`${menuId}-${index}`}
                    role="option"
                    aria-selected={index === selectedIndex}
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => complete(command)}
                    className="flex min-h-8 w-full flex-wrap items-baseline gap-x-3 rounded-sm px-2 py-1 text-left text-xs hover:bg-muted aria-selected:bg-muted"
                  >
                    <span className="text-primary">{command.name}</span>
                    {command.arguments && <span className="text-muted-foreground">{command.arguments}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}
          <Textarea
            ref={input}
            id="composer-input"
            name="message"
            aria-label="消息"
            aria-autocomplete="list"
            aria-controls={menuOpen ? menuId : undefined}
            aria-activedescendant={activeId}
            aria-describedby={menuOpen ? `${menuId}-hint` : undefined}
            value={text}
            onChange={(event) => {
              editDraft(event.target.value);
              setCaret(event.target.selectionStart);
              setDismissed(false);
              setActiveIndex(0);
            }}
            onSelect={(event) => {
              const nextCaret = event.currentTarget.selectionStart;
              if (nextCaret === caret) return;
              setCaret(nextCaret);
              setDismissed(false);
              setActiveIndex(0);
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              setComposing(false);
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={handleKeyDown}
            rows={2}
            required
            placeholder="输入消息…"
            className="min-h-12 resize-none border-0 bg-transparent px-2 py-1.5 text-[13px] leading-relaxed shadow-none placeholder:text-muted-foreground focus-visible:ring-0 dark:bg-transparent"
          />
          <div className="mt-1 flex items-center justify-between gap-3 px-1">
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <CornerDownLeft className="size-3 shrink-0" />
              <span>Enter 发送 · Shift+Enter 换行</span>
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={disabled || sending || !text.trim()}
              className="shrink-0"
            >
              发送
              <ArrowUp className="size-3.5" />
            </Button>
          </div>
        </div>
        <p className="mt-2 text-[10.5px] text-muted-foreground">
          {/^\/goal(?:\s|$)/i.test(prefix) ? "/goal @成员 目标文本 [--continuous] [--duration=4h] [--hold-until-deadline] · /help 查看更多" : "输入 /help 查看所有命令"}
        </p>
      </div>
    </form>
  );
}
