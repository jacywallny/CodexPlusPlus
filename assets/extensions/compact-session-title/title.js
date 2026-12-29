function compactTitleExcerpt(input) {
  const text = String(input || "")
    .replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .replace(/https?:\/\/\S+|[A-Za-z]:[\\/]\S+|(?:^|\s)\/\S+|\b[\w.+-]+@[\w.-]+\b/gu, " ")
    .replace(/(?:bearer\s+|sk-|ghp_|eyJ)[\w./+=-]+|(?:key|token|password|密码|密钥)\s*[:=：]\s*\S+/giu, " ")
    .replace(/\s+/gu, " ").trim();
  return text.length > 900 ? text.slice(0, 520) + " … " + text.slice(-360) : text;
}

function compactTitleIsAutomatic(name, preview, firstMessage) {
  if (!name || ["新对话", "新会话", "New chat", "New conversation", "Untitled", "未命名"].includes(name)) return true;
  return [preview, firstMessage].some((value) => {
    const text = String(value || "").split(/# My request for Codex:\s*/iu).pop().trim();
    return name === text || name === text.split(/\r?\n/u)[0] || name === compactCodexPlusSessionTitle(text, 18);
  });
}

function compactCodexPlusSessionTitle(value, maxLength, firstMessage, wholeClauseOnly = false) {
  const limit = Math.max(8, Math.min(40, Number(maxLength) || 18));
  const genericTitles = new Set(["新对话", "新会话", "New chat", "New conversation", "Untitled", "未命名"]);
  const graphemes = (input) => {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(input), (item) => item.segment);
    }
    return Array.from(input);
  };
  const plainTitle = (input) => {
    const lines = String(input || "").split(/\r?\n/u);
    for (const rawLine of lines) {
      const line = rawLine.trim()
        .replace(/^#{1,6}(?=[ \t]|$)[ \t]*(.*)$/u, (_, heading) =>
          heading.replace(/(?:^|[ \t]+)#+[ \t]*$/u, ""))
        .replace(/\s+/gu, " ")
        .trim();
      if (line) return line;
    }
    return "";
  };
  const cleanClause = (input) => input
    .replace(/[，。！？；：,:;!?]+/g, " ")
    .replace(/[|｜]+/g, " ")
    .replace(/\s+(?:并|和|与)/gu, "并")
    .replace(/\s+/g, " ")
    .trim();
  let text = plainTitle(value);
  if (!text || genericTitles.has(text)) text = plainTitle(firstMessage);
  text = text
    .replace(/^(?:(?:请帮我|可以帮我|帮我|麻烦|请|能否|最近|现在|目前)\s*)+/u, "")
    .replace(/(?:一下|一下子)/gu, "")
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*/g, "")
    .replace(/(?:^|\s)\/(?:[^/\s]+\/)+[^/\s]*/g, " ");
  const rawFirstClause = text.split(/[。！？；!?]/u)[0] || "";
  const full = cleanClause(text);
  if (!full) return "";
  const fullGraphemes = graphemes(full);
  if (fullGraphemes.length <= limit) return full;
  const firstClause = cleanClause(rawFirstClause);
  const firstGraphemes = firstClause ? graphemes(firstClause) : [];
  if (wholeClauseOnly && firstGraphemes.length > limit) {
    const clause = cleanClause(text.split(/[，。！？；,;!?]/u)[0]);
    const size = graphemes(clause).length;
    return size >= 4 && size <= limit ? clause : "";
  }
  const candidateGraphemes = firstGraphemes.length > 0 && firstGraphemes.length <= limit
    ? firstGraphemes
    : fullGraphemes;
  return candidateGraphemes.slice(0, limit).join("").replace(/[\s,，、:：;；-]+$/u, "").trim();
}
