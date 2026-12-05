/**
 * Trustpilot Business review source.
 *
 * Edit this file when the live panel changes. Everything the collector assumes
 * about URLs, query params, response keys, and DOM selectors lives here.
 *
 * Confirmed against the logged-in reviews page on 2026-12 (about 970 reviews):
 *   - Page: https://businessapp.b2b.trustpilot.com/reviews
 *   - Infinite scroll, 20 cards per load. Cards are `div.review`.
 *   - List API (cross-origin, bearer token, no cookies):
 *     GET https://api.trustpilot.com/v1/private/business-units/{businessUnitId}/servicereviews/search
 *       ?fromDate=undefined&toDate=undefined&contacted=undefined&limit=20&offset=0
 *   - The app literally sends the string "undefined" for empty date filters.
 *   - Response: { results: Review[], count: number }
 *   - Pagination: offset += results.length until offset >= count.
 *   - Auth header name is `authorization` (Bearer). The token is minted by the SPA.
 *
 * Still needs a check on the real panel (see README):
 *   - Maximum `limit` the search endpoint accepts. Default stays 20.
 *   - Whether real ISO fromDate/toDate values filter server-side.
 *   - Sort order (early-stop assumes we can detect it from createdAt).
 *   - Public review URL shape.
 *   - DOM fields inside `div.review` (only the card hooks below are confirmed).
 *   - Any extra header besides Authorization (apikey, x-*) required to replay.
 */

export const CONFIG = {
  trustpilot: {
    appOrigin: "https://businessapp.b2b.trustpilot.com",
    reviewsPath: "/reviews",
    apiOrigin: "https://api.trustpilot.com",
    /**
     * Path template. {businessUnitId} is encoded and substituted.
     * Keep the fragment `servicereviews/search` in sync with
     * src/injected/page-bridge.js (that file cannot import this module).
     */
    searchPath: "/v1/private/business-units/{businessUnitId}/servicereviews/search",
    searchMarker: "/servicereviews/search",
    replyPath: "/v1/private/reviews/{reviewId}/reply",
    query: {
      /** Sent verbatim when the user did not set that end of the range. */
      fromDate: "undefined",
      toDate: "undefined",
      contacted: "undefined",
      limit: 20,
      offset: 0
    },
    response: {
      results: "results",
      count: "count"
    },
    /** Used when the user has not chosen a page size, and after a limit error. */
    pageLimit: 20,
    maxPageLimit: 100,
    pageDelayMs: 200,
    maxPages: 5000,
    /** The live panel does not send cookies. Do not switch this to "include". */
    credentials: "omit",
    /**
     * Source values seen on the search payload.
     * Anything else non-empty is treated as an invitation (isInvited: true).
     */
    organicSources: ["organic"]
  },
  /**
   * ASSUMED. Conventional public URL. Confirm on a real review.
   * The search payload does not include a URL.
   */
  reviewUrlTemplate: "https://www.trustpilot.com/reviews/{id}",
  userUrlTemplate: "https://www.trustpilot.com/users/{id}",
  payloadSource: "trustpilot",
  /**
   * Remesita admin API. The origin is fixed in the extension.
   * Tests pass another origin into the pure clients; there is no user-facing override.
   */
  remesita: {
    apiOrigin: "https://api.remesita.com",
    loginPath: "/rest/admin/v1/auth/token",
    logoutPath: "/rest/admin/v1/auth/logout",
    ingestPath: "/rest/admin/v1/reviews/ingest",
    respondPath: "/rest/admin/v1/review/respond",
    concurrency: 3,
    retry: {
      maxAttempts: 5,
      baseDelayMs: 500,
      factor: 2,
      maxDelayMs: 15000
    }
  },
  /** Date inputs on the options page are interpreted in this zone. */
  dateTimeZone: "America/Mexico_City",
  retryGet: {
    maxAttempts: 3,
    baseDelayMs: 400,
    factor: 2,
    maxDelayMs: 8000
  },
  retryPost: {
    maxAttempts: 5,
    baseDelayMs: 500,
    factor: 2,
    maxDelayMs: 15000
  },
  debugLogCap: 80,
  syncedIdCap: 50000,
  dom: {
    /** CONFIRMED on the reviews page. */
    card: "div.review",
    wrapper: ".review__wrapper",
    actions: ".review__actions",
    /**
     * ASSUMED inner hooks. The live card markup was not captured field by field.
     * Point these at the real nodes if the DOM fallback comes back empty.
     * Comma-separated selectors are passed to querySelector.
     */
    idAttribute: "data-review-id",
    link: "a[href*='/reviews/']",
    title: "[data-review-title-typography], [data-service-review-title-typography], [data-testid*='review-title' i], .review__title, .review__header h2, h2, h3",
    text: "[data-service-review-text-typography], [data-testid*='review-text' i], .review__text, .review__content, .review__body, p",
    author: "[data-consumer-name-typography], [data-consumer-profile-link], [data-testid*='consumer-name' i], [data-testid*='author' i], [class*='consumerName' i], [class*='consumer-name' i], [class*='authorName' i], .review__consumer-name, .review__author, .consumer__name, a[href*='/users/']",
    stars: "[data-service-review-rating], [data-stars], [data-testid*='star' i], [data-testid*='rating' i], img[alt*='estrella' i], img[alt*='star' i], .star-rating, [aria-label*='estrella' i], [aria-label*='star' i]",
    starsAttribute: "data-stars",
    date: "[data-service-review-date-time-ago], time[datetime], time, .review__date, .review__published",
    dateAttribute: "datetime",
    reply: "[data-service-review-business-reply-text-typography], [data-testid*='reply-text' i], [data-testid*='business-reply' i], [class*='replyText' i], [class*='businessReply' i], .review__reply, .company-reply, .reply__text",
    replyContainer: "[data-service-review-business-reply-card], [data-testid*='business-reply' i], [data-testid*='company-reply' i], [data-testid*='reply-card' i], [class*='businessReply' i], [class*='companyReply' i], .review__reply, .company-reply",
    replyDate: "[data-service-review-business-reply-date-time-ago], [data-service-review-business-reply-card] time, [data-testid*='business-reply' i] time, .review__reply time, .company-reply time",
    source: ".review__source, .review__badge",
    language: ".review__language",
    country: ".review__country, .consumer__country",
    city: ".review__city, .consumer__city",
    /**
     * ASSUMED null: scroll the nearest scrollable ancestor of the first card,
     * otherwise the window. Set a CSS selector if reviews live in a nested pane.
     */
    scrollContainer: null,
    scrollPauseMs: 700,
    stableRoundsToStop: 3,
    maxRounds: 200
  }
};
