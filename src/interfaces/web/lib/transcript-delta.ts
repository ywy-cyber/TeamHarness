export function applyTranscriptDelta(previous: string | null, data: string): string {
  const patch = JSON.parse(data) as {base?: unknown; prefix?: unknown; suffix?: unknown; text?: unknown} | null;
  if (previous === null || !patch || patch.base !== previous.length ||
      typeof patch.prefix !== "number" || !Number.isSafeInteger(patch.prefix) || patch.prefix < 0 ||
      typeof patch.suffix !== "number" || !Number.isSafeInteger(patch.suffix) || patch.suffix < 0 ||
      patch.prefix + patch.suffix > previous.length || typeof patch.text !== "string") {
    throw new Error("聊天流差量无效");
  }
  return previous.slice(0, patch.prefix) + patch.text + previous.slice(previous.length - patch.suffix);
}
