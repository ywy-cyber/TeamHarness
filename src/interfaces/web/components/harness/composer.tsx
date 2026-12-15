"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, CornerDownLeft } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { goalTaskCompletion } from "@/lib/goal-completion";
import { mergeAgentIds, type Task } from "@/lib/harness-api";

const QUICK_COMMANDS = [
  { name: "/goal", arguments: "@A @B --T-0001 · 每行一个目标" },
  { name: "/goal list", arguments: "" },
  { name: "/goal pause", arguments: "G-0001" },
  { name: "/goal resume", arguments: "G-0001" },
  { name: "/goal cancel", arguments: "G-0001" },
  { name: "/new_task", arguments: "目标 @A @B" },
  { name: "/satisfy_task", arguments: "T-0001 证据" },
  { name: "/event", arguments: "事项 | 说明 @A" },
  { name: "/add_agent", arguments: "@C" },
  { name: "/remove_agent", arguments: "@C" },
  { name: "/list_agent", arguments: "" },
  { name: "/permissions", arguments: "· 管理当前会话的权限档位" },
  { name: "/stop", arguments: "" },
  { name: "/help", arguments: "" },
];

export function Composer({
  onSend,
  disabled,
  participants,
  presets,
  tasks = [],
  libraryAgents = [],
}: {
  onSend: (text: string, requestId?: string) => Promise<boolean>;
  disabled?: boolean;
  tasks?: Task[];
  participants: string[];
  presets: string[];
  /** Agent 版本库里的 agent id（`versions[].id` 去重）；读不到时留空即可。 */
  libraryAgents?: string[];
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [caret, setCaret] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const requestId = useRef<string | undefined>(undefined);
  const draftRevision = useRef(0);
  const submitting = useRef(false);
  const menuId = useId();
  const prefix = text.trimStart();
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
  const task = goalTaskCompletion(text, caret, tasks);
  const matches = task ? task.matches : mention
    ? candidates
        .filter((agent) => agent.toLowerCase().startsWith(mention[1].toLowerCase()))
        .map((agent) => ({ name: `@${agent}`, arguments: agent === "all" && !prefix.startsWith("/") ? "全体 Agent" : "" }))
    : /^\/(?:[a-z_]*|goal [a-z]+)$/.test(line) && caret === text.length && (!lineStart || batch)
      ? QUICK_COMMANDS.filter((command) => command.name.startsWith(line) && (!batch || command.name === "/goal"))
      : [];
  const menuOpen = focused && !composing && !dismissed && !disabled && !sending && matches.length > 0;
  const selectedIndex = activeIndex < matches.length ? activeIndex : 0;
  const activeId = menuOpen ? `${menuId}-${selectedIndex}` : undefined;

  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    const value = text.trim();
    if (!value || disabled || submitting.current) return;
    if (/^\/new_task(?:\s|$)/i.test(value)) requestId.current ??= crypto.randomUUID();
    const revision = draftRevision.current;
    submitting.current = true;
    setSending(true);
    try {
      const accepted = await onSend(value, requestId.current);
      if (accepted && revision === draftRevision.current) {
        requestId.current = undefined;
        setText("");
      }
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  function editDraft(next: string) {
    if (next !== text) {
      draftRevision.current += 1;
      requestId.current = undefined;
      setText(next);
    }
  }

  function complete(command: (typeof QUICK_COMMANDS)[number]) {
    const tail = text.slice(mentionEnd);
    const insertion = task ? text.slice(0, task.start) + command.name : mention
      ? `${text.slice(0, mentionStart)}${command.name}${/^\s/.test(tail) ? "" : " "}`
      : `${text.slice(0, lineStart)}${command.name}${command.arguments ? " " : ""}`;
    setDismissed(true);
    editDraft(insertion + (task ? task.tail : mention ? tail : ""));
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
          {menuOpen && (
            <div className="absolute inset-x-0 bottom-full z-20 mb-2 max-w-md rounded-md border border-border bg-card font-mono shadow-lg">
              <div id={`${menuId}-hint`} className="border-b border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
                ↑↓ 导航 · Enter / Tab 补全 · Esc 关闭
              </div>
              <div id={menuId} role="listbox" aria-label={task ? "可选任务" : mention ? "可选 Agent" : "斜杠命令"} className="max-h-[35dvh] overflow-y-auto p-1">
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
          {/^\/goal(?:\s|$)/i.test(prefix) ? "/goal @成员 --任务号 · 可追加 --max-rounds=5 · 每行一个目标" : "输入 /help 查看所有命令"}
        </p>
      </div>
    </form>
  );
}
