import type {
  MediaEntity,
  RawCommunityInfo,
  RawSpaceDetail,
  RawTrend,
  RawTweet,
  RawUserInfo,
} from "../twitter/types.js";

export interface CompactAuthor {
  id?: string;
  username?: string;
  name?: string;
  verified?: boolean;
  verified_type?: string;
  followers?: number;
}

export interface CompactUser extends CompactAuthor {
  url?: string;
  bio?: string;
  location?: string;
  following?: number;
  tweets_count?: number;
  created_at?: string;
  protected?: boolean;
  pinned_tweet_ids?: string[];
  is_automated?: boolean;
  automated_by?: string;
  unavailable?: boolean;
  unavailable_reason?: string;
}

export interface CompactMedia {
  type: string;
  url: string;
}

export interface CompactTweet {
  id: string;
  url?: string;
  created_at?: string;
  lang?: string;
  author?: CompactAuthor;
  text: string;
  metrics?: {
    likes?: number;
    retweets?: number;
    replies?: number;
    quotes?: number;
    views?: number;
    bookmarks?: number;
  };
  media?: CompactMedia[];
  urls?: string[];
  in_reply_to?: {
    tweet_id?: string;
    username?: string;
  };
  conversation_id?: string;
  is_article_candidate?: boolean;
  quoted_tweet?: CompactTweet;
  retweeted_tweet?: CompactTweet;
}

const TCO_ONLY_REGEX = /^https?:\/\/t\.co\/[A-Za-z0-9]+$/;

/**
 * Heuristically detects whether a tweet is likely sharing an X Article.
 */
export function detectArticleCandidate(tweet: RawTweet): boolean {
  if (tweet.article && typeof tweet.article === "object") {
    return true;
  }

  const urls = tweet.entities?.urls ?? [];
  for (const u of urls) {
    const expanded = u.expanded_url ?? u.display_url ?? "";
    if (/x\.com\/(?:i|[^/]+)\/article\//i.test(expanded)) {
      return true;
    }
  }

  // X Article sharing tweets frequently have ONLY a single t.co link as text and no standard media
  const trimmedText = (tweet.text ?? "").trim();
  const hasMedia = extractMedia(tweet).length > 0;
  if (TCO_ONLY_REGEX.test(trimmedText) && !hasMedia && !tweet.isRetweet && !tweet.isQuote) {
    return true;
  }

  return false;
}

export function expandTweetText(tweet: RawTweet): string {
  let text = tweet.text ?? "";
  const urls = tweet.entities?.urls ?? [];
  for (const entity of urls) {
    if (entity.url && entity.expanded_url) {
      text = text.split(entity.url).join(entity.expanded_url);
    }
  }
  return text;
}

function extractMedia(tweet: RawTweet): CompactMedia[] {
  const rawList: MediaEntity[] = [
    ...(tweet.extendedEntities?.media ?? []),
    ...(tweet.entities?.media ?? []),
  ];
  const seen = new Set<string>();
  const media: CompactMedia[] = [];

  for (const item of rawList) {
    let url = item.media_url_https ?? item.url ?? "";
    if (item.type === "video" || item.type === "animated_gif") {
      const mp4s = (item.video_info?.variants ?? [])
        .filter((v) => v.content_type === "video/mp4" && v.url)
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
      if (mp4s[0]?.url) {
        url = mp4s[0].url;
      }
    }
    if (url && !seen.has(url)) {
      seen.add(url);
      media.push({ type: item.type ?? "photo", url });
    }
  }
  return media;
}

export function compactAuthor(user: RawUserInfo): CompactAuthor {
  const author: CompactAuthor = {};
  const username = user.userName ?? user.screen_name;
  if (user.id) author.id = user.id;
  if (username) author.username = username;
  if (user.name) author.name = user.name;
  if (user.isBlueVerified) author.verified = true;
  if (user.verifiedType) author.verified_type = user.verifiedType;
  if (typeof user.followers === "number") author.followers = user.followers;
  return author;
}

export function compactUser(user: RawUserInfo): CompactUser {
  const out: CompactUser = compactAuthor(user);
  if (user.url) out.url = user.url;
  const bio = user.description ?? user.profile_bio?.description;
  if (bio) out.bio = bio;
  if (user.location) out.location = user.location;
  if (typeof user.following === "number") out.following = user.following;
  if (typeof user.statusesCount === "number") out.tweets_count = user.statusesCount;
  if (user.createdAt) out.created_at = user.createdAt;
  if (user.protected) out.protected = true;
  if (user.pinnedTweetIds && user.pinnedTweetIds.length > 0) {
    out.pinned_tweet_ids = user.pinnedTweetIds;
  }
  if (user.isAutomated) {
    out.is_automated = true;
    if (user.automatedBy) out.automated_by = user.automatedBy;
  }
  if (user.unavailable) {
    out.unavailable = true;
    if (user.unavailableReason || user.message) {
      out.unavailable_reason = user.unavailableReason ?? user.message;
    }
  }
  return out;
}

export function compactTweet(tweet: RawTweet, depth = 0): CompactTweet {
  const out: CompactTweet = {
    id: tweet.id ?? "",
    text: expandTweetText(tweet),
  };

  if (tweet.url) out.url = tweet.url;
  if (tweet.createdAt) out.created_at = tweet.createdAt;
  if (tweet.lang) out.lang = tweet.lang;
  if (tweet.author) out.author = compactAuthor(tweet.author);

  const metrics: NonNullable<CompactTweet["metrics"]> = {};
  if (typeof tweet.likeCount === "number" && tweet.likeCount > 0) metrics.likes = tweet.likeCount;
  if (typeof tweet.retweetCount === "number" && tweet.retweetCount > 0)
    metrics.retweets = tweet.retweetCount;
  if (typeof tweet.replyCount === "number" && tweet.replyCount > 0)
    metrics.replies = tweet.replyCount;
  if (typeof tweet.quoteCount === "number" && tweet.quoteCount > 0)
    metrics.quotes = tweet.quoteCount;
  if (typeof tweet.viewCount === "number" && tweet.viewCount > 0) metrics.views = tweet.viewCount;
  if (typeof tweet.bookmarkCount === "number" && tweet.bookmarkCount > 0)
    metrics.bookmarks = tweet.bookmarkCount;
  if (Object.keys(metrics).length > 0) {
    out.metrics = metrics;
  }

  const media = extractMedia(tweet);
  if (media.length > 0) out.media = media;

  const expandedUrls = (tweet.entities?.urls ?? [])
    .map((u) => u.expanded_url)
    .filter((u): u is string => Boolean(u));
  if (expandedUrls.length > 0) out.urls = [...new Set(expandedUrls)];

  if (tweet.isReply || tweet.inReplyToId || tweet.inReplyToUsername) {
    out.in_reply_to = {};
    if (tweet.inReplyToId) out.in_reply_to.tweet_id = tweet.inReplyToId;
    if (tweet.inReplyToUsername) out.in_reply_to.username = tweet.inReplyToUsername;
  }

  if (tweet.conversationId && tweet.conversationId !== tweet.id) {
    out.conversation_id = tweet.conversationId;
  }

  if (detectArticleCandidate(tweet)) {
    out.is_article_candidate = true;
  }

  // Cap nested tweets to depth 1 to avoid context explosion
  if (depth < 1) {
    if (tweet.quoted_tweet && typeof tweet.quoted_tweet === "object") {
      out.quoted_tweet = compactTweet(tweet.quoted_tweet, depth + 1);
    }
    if (tweet.retweeted_tweet && typeof tweet.retweeted_tweet === "object") {
      out.retweeted_tweet = compactTweet(tweet.retweeted_tweet, depth + 1);
    }
  }

  return out;
}

export function compactCommunity(info: RawCommunityInfo) {
  return {
    id: info.id,
    name: info.name,
    description: info.description,
    member_count: info.member_count,
    join_policy: info.join_policy,
    created_at: info.created_at,
    rules: info.rules?.map((r) => ({ name: r.name, description: r.description })),
    creator: info.creator ? compactAuthor(info.creator) : undefined,
    admin: info.admin ? compactAuthor(info.admin) : undefined,
  };
}

export function compactTrend(trend: RawTrend) {
  return {
    rank: trend.rank,
    name: trend.name,
    query: trend.target?.query,
    meta: trend.meta_description || undefined,
  };
}

export function compactSpace(space: RawSpaceDetail) {
  return {
    id: space.id,
    title: space.title,
    state: space.state,
    created_at: space.created_at,
    started_at: space.started_at,
    scheduled_start: space.scheduled_start,
    ended_at: space.ended_at,
    live_listeners: space.total_live_listeners,
    replay_watched: space.total_replay_watched,
    creator: space.creator ? compactAuthor(space.creator) : undefined,
    participants_total: space.participants?.total,
    hosts: space.participants?.admins?.map(compactAuthor),
    speakers: space.participants?.speakers?.map(compactAuthor),
  };
}
