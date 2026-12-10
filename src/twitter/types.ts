export interface UrlEntity {
  display_url?: string;
  expanded_url?: string;
  url?: string;
  indices?: number[];
}

export interface MediaEntity {
  type?: string;
  media_url_https?: string;
  url?: string;
  expanded_url?: string;
  video_info?: {
    variants?: Array<{
      bitrate?: number;
      content_type?: string;
      url?: string;
    }>;
  };
}

export interface TweetEntities {
  hashtags?: Array<{ text?: string }>;
  urls?: UrlEntity[];
  user_mentions?: Array<{
    id_str?: string;
    name?: string;
    screen_name?: string;
  }>;
  media?: MediaEntity[];
}

export interface RawUserInfo {
  id?: string;
  userName?: string;
  screen_name?: string;
  name?: string;
  url?: string;
  description?: string;
  location?: string;
  followers?: number;
  following?: number;
  statusesCount?: number;
  favouritesCount?: number;
  mediaCount?: number;
  createdAt?: string;
  isBlueVerified?: boolean;
  verifiedType?: string;
  protected?: boolean;
  pinnedTweetIds?: string[];
  isAutomated?: boolean;
  automatedBy?: string;
  unavailable?: boolean;
  unavailableReason?: string;
  message?: string;
  profile_bio?: {
    description?: string;
    entities?: {
      url?: { urls?: UrlEntity[] };
      description?: { urls?: UrlEntity[] };
    };
  };
  [key: string]: unknown;
}

export interface RawTweet {
  id?: string;
  url?: string;
  text?: string;
  createdAt?: string;
  lang?: string;
  retweetCount?: number;
  replyCount?: number;
  likeCount?: number;
  quoteCount?: number;
  viewCount?: number;
  bookmarkCount?: number;
  isReply?: boolean;
  isRetweet?: boolean;
  isQuote?: boolean;
  possiblySensitive?: boolean;
  inReplyToId?: string;
  inReplyToUserId?: string;
  inReplyToUsername?: string;
  conversationId?: string;
  author?: RawUserInfo;
  entities?: TweetEntities;
  extendedEntities?: {
    media?: MediaEntity[];
  };
  quoted_tweet?: RawTweet | null;
  retweeted_tweet?: RawTweet | null;
  article?: {
    title?: string;
    preview_text?: string;
    [key: string]: unknown;
  } | null;
  card?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface InlineStyleRange {
  offset?: number;
  length?: number;
  style?: string;
}

export interface RawArticleBlock {
  type?:
    | "unstyled"
    | "header-one"
    | "header-two"
    | "header-three"
    | "header-four"
    | "blockquote"
    | "code-block"
    | "unordered-list-item"
    | "ordered-list-item"
    | "image"
    | "gif"
    | "markdown"
    | "divider"
    | string;
  text?: string;
  inlineStyleRanges?: InlineStyleRange[];
  url?: string;
  previewUrl?: string;
  width?: number;
  height?: number;
}

export interface RawArticle {
  author?: RawUserInfo;
  replyCount?: number;
  likeCount?: number;
  quoteCount?: number;
  viewCount?: number;
  createdAt?: string;
  title?: string;
  preview_text?: string;
  cover_media_img_url?: string;
  contents?: RawArticleBlock[];
  [key: string]: unknown;
}

export interface RawArticleResponse {
  article?: RawArticle | null;
  status?: string;
  message?: string;
  msg?: string;
}

export interface RawTweetsPage {
  tweets?: RawTweet[];
  has_next_page?: boolean;
  next_cursor?: string;
  status?: string;
  msg?: string;
  message?: string;
}

export interface RawUserLastTweetsResponse {
  status?: string;
  msg?: string;
  data?: {
    pin_tweet?: RawTweet | null;
    tweets?: RawTweet[];
  };
  tweets?: RawTweet[];
  has_next_page?: boolean;
  next_cursor?: string;
}

export interface RawUsersPage {
  users?: RawUserInfo[];
  followers?: RawUserInfo[];
  followings?: RawUserInfo[];
  members?: RawUserInfo[];
  has_next_page?: boolean;
  next_cursor?: string;
  status?: string;
  msg?: string;
}

export interface RawCommunityInfo {
  id?: string;
  name?: string;
  description?: string;
  member_count?: number;
  question?: string;
  join_policy?: string;
  created_at?: string;
  rules?: Array<{ id?: string; name?: string; description?: string }>;
  creator?: RawUserInfo;
  admin?: RawUserInfo;
  [key: string]: unknown;
}

export interface RawTrend {
  name?: string;
  target?: { query?: string };
  rank?: number;
  meta_description?: string;
  [key: string]: unknown;
}

export interface RawSpaceDetail {
  id?: string;
  title?: string;
  state?: string;
  created_at?: string;
  started_at?: string;
  scheduled_start?: string;
  ended_at?: string;
  total_live_listeners?: number;
  total_replay_watched?: number;
  creator?: RawUserInfo;
  participants?: {
    total?: number;
    admins?: RawUserInfo[];
    speakers?: RawUserInfo[];
  };
  [key: string]: unknown;
}

export interface RawMyInfoResponse {
  recharge_credits?: number;
}
