import { describe, expect, it } from "vitest";
import {
  normalizeUsername,
  parseCommunityId,
  parseListId,
  parseSpaceId,
  parseTweetId,
  UrlParseError,
} from "../src/twitter/url-parser.js";

describe("url-parser", () => {
  it("parses raw tweet IDs and X/Twitter status URLs", () => {
    expect(parseTweetId("1905545699552375179")).toBe("1905545699552375179");
    expect(parseTweetId("https://x.com/elonmusk/status/1905545699552375179?s=20&t=abc")).toBe(
      "1905545699552375179",
    );
    expect(parseTweetId("https://twitter.com/user_1/status/1234567890/photo/1")).toBe("1234567890");
    expect(parseTweetId("https://fxtwitter.com/i/web/status/999888777")).toBe("999888777");
    expect(parseTweetId("x.com/user/status/42")).toBe("42");
  });

  it("raises a dedicated error for /i/article/<id> direct links", () => {
    try {
      parseTweetId("https://x.com/i/article/1234567890");
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(UrlParseError);
      expect((err as UrlParseError).code).toBe("ARTICLE_URL_NEEDS_TWEET_ID");
    }
  });

  it("parses list, community, space IDs and usernames", () => {
    expect(parseListId("https://x.com/i/lists/1801234567890?s=20")).toBe("1801234567890");
    expect(parseListId("1801234567890")).toBe("1801234567890");
    expect(parseCommunityId("https://x.com/i/communities/1500000000")).toBe("1500000000");
    expect(parseSpaceId("https://x.com/i/spaces/1vAxRABCdefXY?s=20")).toBe("1vAxRABCdefXY");
    expect(normalizeUsername("@OpenAI")).toBe("OpenAI");
    expect(normalizeUsername("https://x.com/AnthropicAI?lang=en")).toBe("AnthropicAI");
  });
});
