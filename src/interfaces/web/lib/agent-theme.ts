import type { CSSProperties } from "react";

// 色相间隔有意拉开；颜色只依赖 ID，不受会话、排序或成员增删影响。
const HUES = [215, 295, 148, 335, 65, 245, 92, 320, 178, 27, 270, 120];
const RESERVED_SOURCES = new Set(["user", "system", "harness"]);

export function agentTheme(id: string | null | undefined) {
  if (!id || RESERVED_SOURCES.has(id.toLowerCase())) return undefined;
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return {
    "data-agent-theme": id,
    style: { "--agent-hue": HUES[hash % HUES.length] } as CSSProperties,
  };
}
