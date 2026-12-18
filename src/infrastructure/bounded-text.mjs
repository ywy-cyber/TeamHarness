export function boundedText(text, limit) {
  const end = text.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit;
  return text.slice(0, end).toWellFormed();
}
