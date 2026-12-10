import type { InlineStyleRange, RawArticle, RawArticleBlock } from "../twitter/types.js";
import { compactUser } from "./compact.js";

export const DEFAULT_MAX_ARTICLE_CHARS = 50_000;

export interface FormattedArticle {
  title: string;
  preview_text?: string;
  cover_image?: string;
  author?: ReturnType<typeof compactUser>;
  created_at?: string;
  metrics: {
    likes?: number;
    replies?: number;
    quotes?: number;
    views?: number;
  };
  markdown: string;
  truncated: boolean;
  total_chars: number;
}

type SupportedStyle = "bold" | "italic" | "code" | "strikethrough";

function normalizeStyle(style: unknown): SupportedStyle | null {
  if (typeof style !== "string") return null;
  switch (style.trim().toLowerCase()) {
    case "bold":
      return "bold";
    case "italic":
      return "italic";
    case "code":
      return "code";
    case "strikethrough":
      return "strikethrough";
    default:
      return null;
  }
}

function wrapSegmentWithStyles(segment: string, styles: Set<SupportedStyle>): string {
  if (!segment || styles.size === 0) return segment;

  // Preserve leading/trailing whitespace outside Markdown delimiters so CommonMark parses cleanly
  const match = segment.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match) return segment;
  const leading = match[1] ?? "";
  const core = match[2] ?? "";
  const trailing = match[3] ?? "";
  if (!core) return segment;

  let out = core;
  if (styles.has("code")) {
    const fence = out.includes("`") ? "``" : "`";
    out = `${fence}${out}${fence}`;
  } else {
    if (styles.has("strikethrough")) {
      out = `~~${out}~~`;
    }
    if (styles.has("bold") && styles.has("italic")) {
      out = `***${out}***`;
    } else if (styles.has("bold")) {
      out = `**${out}**`;
    } else if (styles.has("italic")) {
      out = `*${out}*`;
    }
  }
  return `${leading}${out}${trailing}`;
}

/**
 * Defensively applies Draft.js inlineStyleRanges to a text string.
 * Splits at style boundaries so nested/overlapping ranges never produce broken Markdown,
 * ignores unknown/malformed ranges, and falls back to raw text on any unexpected error.
 */
export function applyInlineStyles(
  text: string,
  ranges?: InlineStyleRange[],
  options?: { ignoreBold?: boolean },
): string {
  if (!text || !Array.isArray(ranges) || ranges.length === 0) {
    return text;
  }

  try {
    const len = text.length;
    const valid: Array<{ start: number; end: number; style: SupportedStyle }> = [];

    for (const r of ranges) {
      if (!r || typeof r !== "object") continue;
      const style = normalizeStyle(r.style);
      if (!style) continue;
      if (options?.ignoreBold && style === "bold") continue;
      if (typeof r.offset !== "number" || typeof r.length !== "number") continue;
      if (!Number.isFinite(r.offset) || !Number.isFinite(r.length) || r.length <= 0) continue;

      const start = Math.max(0, Math.min(len, Math.floor(r.offset)));
      const end = Math.max(0, Math.min(len, Math.floor(r.offset + r.length)));
      if (end <= start) continue;

      valid.push({ start, end, style });
    }

    if (valid.length === 0) return text;

    const boundarySet = new Set<number>([0, len]);
    for (const r of valid) {
      boundarySet.add(r.start);
      boundarySet.add(r.end);
    }
    // Also split on newlines so style markers never span across blank lines
    for (let i = 0; i < len; i += 1) {
      if (text[i] === "\n") {
        boundarySet.add(i);
        boundarySet.add(i + 1);
      }
    }

    const boundaries = Array.from(boundarySet).sort((a, b) => a - b);
    const parts: string[] = [];

    for (let i = 0; i < boundaries.length - 1; i += 1) {
      const segStart = boundaries[i]!;
      const segEnd = boundaries[i + 1]!;
      if (segEnd <= segStart) continue;

      const chunk = text.slice(segStart, segEnd);
      if (chunk === "\n") {
        parts.push(chunk);
        continue;
      }

      const active = new Set<SupportedStyle>();
      for (const r of valid) {
        if (r.start <= segStart && r.end >= segEnd) {
          active.add(r.style);
        }
      }
      parts.push(wrapSegmentWithStyles(chunk, active));
    }

    return parts.join("");
  } catch {
    return text;
  }
}

function isListBlockType(type: string): boolean {
  return type === "unordered-list-item" || type === "ordered-list-item";
}

export function renderArticleBlocksToMarkdown(blocks: RawArticleBlock[] = []): string {
  const lines: string[] = [];
  let orderedIndex = 0;
  let prevWasList = false;

  for (const block of blocks) {
    const type = block.type ?? "unstyled";
    const rawText = block.text ?? "";
    const isList = isListBlockType(type);

    // Ensure a blank line separates a completed list from any following non-list block
    if (prevWasList && !isList && lines.length > 0 && lines[lines.length - 1] !== "") {
      lines.push("");
    }
    if (type !== "ordered-list-item") {
      orderedIndex = 0;
    }

    const styled = (ignoreBold = false) =>
      applyInlineStyles(rawText, block.inlineStyleRanges, { ignoreBold }).trim();

    switch (type) {
      case "header-one": {
        const text = styled(true);
        if (text) lines.push(`# ${text}`, "");
        break;
      }
      case "header-two": {
        const text = styled(true);
        if (text) lines.push(`## ${text}`, "");
        break;
      }
      case "header-three": {
        const text = styled(true);
        if (text) lines.push(`### ${text}`, "");
        break;
      }
      case "header-four": {
        const text = styled(true);
        if (text) lines.push(`#### ${text}`, "");
        break;
      }
      case "blockquote": {
        const text = styled();
        if (text) {
          for (const line of text.split("\n")) {
            const trimmedLine = line.trim();
            lines.push(trimmedLine ? `> ${trimmedLine}` : ">");
          }
          lines.push("");
        }
        break;
      }
      case "code-block": {
        const code = rawText.replace(/\n+$/, "");
        if (code.trim()) {
          lines.push("```", code, "```", "");
        }
        break;
      }
      case "unordered-list-item": {
        const text = styled();
        if (text) lines.push(`- ${text}`);
        break;
      }
      case "ordered-list-item": {
        orderedIndex += 1;
        const text = styled();
        if (text) lines.push(`${orderedIndex}. ${text}`);
        break;
      }
      case "divider":
        lines.push("---", "");
        break;
      case "image":
        if (block.url) lines.push(`![image](${block.url})`, "");
        break;
      case "gif":
        if (block.url) lines.push(`[GIF](${block.url})`, "");
        break;
      case "markdown": {
        const text = rawText.trim();
        if (text) lines.push(text, "");
        break;
      }
      case "unstyled":
      default: {
        const text = styled();
        if (text) lines.push(text, "");
        break;
      }
    }

    prevWasList = isList;
  }

  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatArticle(
  article: RawArticle,
  maxChars = DEFAULT_MAX_ARTICLE_CHARS,
): FormattedArticle {
  const fullMarkdown = renderArticleBlocksToMarkdown(article.contents);
  const totalChars = fullMarkdown.length;
  const truncated = totalChars > maxChars;
  const markdown = truncated
    ? `${fullMarkdown.slice(0, maxChars)}\n\n...[truncated: showing ${maxChars} of ${totalChars} characters]`
    : fullMarkdown;

  const metrics: FormattedArticle["metrics"] = {};
  if (typeof article.likeCount === "number") metrics.likes = article.likeCount;
  if (typeof article.replyCount === "number") metrics.replies = article.replyCount;
  if (typeof article.quoteCount === "number") metrics.quotes = article.quoteCount;
  if (typeof article.viewCount === "number") metrics.views = article.viewCount;

  const result: FormattedArticle = {
    title: article.title ?? "",
    metrics,
    markdown,
    truncated,
    total_chars: totalChars,
  };

  if (article.preview_text) result.preview_text = article.preview_text;
  if (article.cover_media_img_url) result.cover_image = article.cover_media_img_url;
  if (article.author) result.author = compactUser(article.author);
  if (article.createdAt) result.created_at = article.createdAt;

  return result;
}
