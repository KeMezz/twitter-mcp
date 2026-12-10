import { describe, expect, it } from "vitest";
import {
  applyInlineStyles,
  formatArticle,
  renderArticleBlocksToMarkdown,
} from "../src/format/article-markdown.js";
import { compactTweet, detectArticleCandidate } from "../src/format/compact.js";
import type { RawTweet } from "../src/twitter/types.js";

describe("formatters", () => {
  it("converts X Article blocks to clean Markdown, separates lists, renders blockquotes & inline styles, and respects maxChars", () => {
    const md = renderArticleBlocksToMarkdown([
      { type: "header-one", text: "Intro" },
      {
        type: "unstyled",
        text: "Part 1) Morning – Vision",
        inlineStyleRanges: [{ offset: 0, length: 24, style: "Bold" }],
      },
      { type: "unordered-list-item", text: "Bullet A" },
      { type: "unordered-list-item", text: "Bullet B" },
      { type: "ordered-list-item", text: "Step one" },
      { type: "ordered-list-item", text: "Step two" },
      { type: "unstyled", text: "Paragraph immediately after list." },
      {
        type: "blockquote",
        text: "Trust only movement.\n\n– Alfred Adler",
      },
      { type: "code-block", text: "const x = 1;" },
      { type: "header-four", text: "Subhead 4" },
      { type: "divider" },
      { type: "image", url: "https://pbs.twimg.com/media/example.jpg" },
    ]);

    expect(md).toContain("# Intro");
    expect(md).toContain("**Part 1) Morning – Vision**");
    expect(md).toContain("- Bullet A\n- Bullet B");
    expect(md).toContain("1. Step one\n2. Step two\n\nParagraph immediately after list.");
    expect(md).toContain("> Trust only movement.\n>\n> – Alfred Adler");
    expect(md).toContain("```\nconst x = 1;\n```");
    expect(md).toContain("#### Subhead 4");
    expect(md).toContain("![image](https://pbs.twimg.com/media/example.jpg)");

    // Default maxChars is 50,000 so a 32,000-char article is not truncated
    const longNotTruncated = formatArticle({
      title: "32k Article",
      contents: [{ type: "unstyled", text: "x".repeat(32_000) }],
    });
    expect(longNotTruncated.truncated).toBe(false);
    expect(longNotTruncated.total_chars).toBe(32_000);

    const formatted = formatArticle(
      {
        title: "Long Post",
        likeCount: 120,
        contents: [{ type: "unstyled", text: "a".repeat(200) }],
      },
      50,
    );
    expect(formatted.truncated).toBe(true);
    expect(formatted.total_chars).toBe(200);
    expect(formatted.markdown).toContain("showing 50 of 200 characters");
  });

  it("defensively handles overlapping, whitespace-padded, unknown, and out-of-bounds inlineStyleRanges", () => {
    expect(
      applyInlineStyles("Hello bold and italic world", [
        { offset: 6, length: 5, style: "Bold" }, // includes trailing space
        { offset: 15, length: 6, style: "Italic" },
      ]),
    ).toBe("Hello **bold** and *italic* world");

    // Overlapping Bold + Italic splits cleanly without crossed tags
    expect(
      applyInlineStyles("abcdef", [
        { offset: 0, length: 4, style: "Bold" },
        { offset: 2, length: 4, style: "Italic" },
      ]),
    ).toBe("**ab*****cd****ef*");

    // Unknown styles and malformed/out-of-bounds ranges do not throw or corrupt text
    expect(
      applyInlineStyles("Safe text", [
        { offset: -5, length: 3, style: "Bold" },
        { offset: 0, length: 999, style: "Underline" },
        { offset: 100, length: 10, style: "Italic" },
        { offset: 0, length: 0, style: "Bold" },
      ]),
    ).toBe("Safe text");
  });

  it("detects article candidates and compacts bloated tweet payloads", () => {
    const tcoOnlyTweet: RawTweet = {
      id: "100",
      text: "https://t.co/abc123XYZ",
      likeCount: 50,
      retweetCount: 0,
      author: {
        id: "u1",
        userName: "writer",
        name: "Writer",
        isBlueVerified: true,
        profilePicture: "https://example.com/pic.jpg",
        canDm: false,
        withheldInCountries: [],
      },
    };

    expect(detectArticleCandidate(tcoOnlyTweet)).toBe(true);

    const compact = compactTweet(tcoOnlyTweet);
    expect(compact.is_article_candidate).toBe(true);
    expect(compact.author).toEqual({
      id: "u1",
      username: "writer",
      name: "Writer",
      verified: true,
    });
    expect(compact.metrics).toEqual({ likes: 50 });
  });

  it("expands t.co links and caps nested quoted tweets to depth 1", () => {
    const tweet: RawTweet = {
      id: "1",
      text: "Check this https://t.co/short1",
      entities: {
        urls: [{ url: "https://t.co/short1", expanded_url: "https://example.com/article" }],
      },
      quoted_tweet: {
        id: "2",
        text: "Quoted level 1",
        quoted_tweet: {
          id: "3",
          text: "Quoted level 2 should be omitted",
        },
      },
    };

    const compact = compactTweet(tweet);
    expect(compact.text).toBe("Check this https://example.com/article");
    expect(compact.quoted_tweet?.id).toBe("2");
    expect(compact.quoted_tweet?.quoted_tweet).toBeUndefined();
  });
});
