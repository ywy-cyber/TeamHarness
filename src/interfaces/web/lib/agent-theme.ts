import { createContext } from "react";
import type { CSSProperties } from "react";

export const AGENT_COLOR_PRESETS = [
  [25, "珊瑚"], [45, "暖橙"], [65, "琥珀"], [90, "金黄"],
  [115, "青柠"], [135, "嫩绿"], [155, "翠绿"], [175, "薄荷"],
  [195, "湖青"], [215, "天蓝"], [235, "海蓝"], [255, "靛蓝"],
  [275, "鸢尾"], [295, "薰衣草"], [315, "兰紫"], [335, "玫粉"],
] as const;

export type AgentColors = Record<string, number>;
export const AgentColorsContext = createContext<AgentColors | undefined>(undefined);

const RESERVED_SOURCES = new Set(["user", "system", "harness"]);
const BUILTIN_HUES = new Map([["fuhua", 195], ["qianyin", 315]]);

export function agentHue(id: string, colors?: AgentColors): number {
  if (colors && Object.hasOwn(colors, id)) {
    const hue = colors[id];
    if (Number.isInteger(hue) && hue >= 0 && hue < 360) return hue;
  }
  const builtin = BUILTIN_HUES.get(id.toLowerCase());
  if (builtin !== undefined) return builtin;
  // 与顺序和成员增删无关；用散列高低位混合，再从色板取色。
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  const slot = ((hash ^ (hash >>> 16)) >>> 0) % AGENT_COLOR_PRESETS.length;
  return AGENT_COLOR_PRESETS[slot][0];
}

export function agentTheme(id: string | null | undefined, colors?: AgentColors) {
  if (!id || RESERVED_SOURCES.has(id.toLowerCase())) return undefined;
  return {
    "data-agent-theme": id,
    style: { "--agent-hue": agentHue(id, colors) } as CSSProperties,
  };
}
