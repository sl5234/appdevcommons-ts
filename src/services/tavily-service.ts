/**
 * The Tavily client methods TavilyService uses. The client returned by `tavily()` from
 * `@tavily/core` fits this shape, so this package doesn't depend on the Tavily SDK itself.
 */
export interface TavilyClient<SearchResponse = unknown> {
  search(
    query: string,
    options: { searchDepth: TavilySearchDepth; maxResults: number },
  ): Promise<SearchResponse>;
  extract(urls: string[], options: { format: "markdown" }): Promise<TavilyExtractResponse>;
}

/** How thoroughly Tavily searches. */
export type TavilySearchDepth = "basic" | "advanced";

/** The parts of a Tavily extract response that TavilyService reads. */
export interface TavilyExtractResponse {
  results: { rawContent: string }[];
  failedResults?: { error?: string }[];
}

/** Optional settings for `TavilyService.search`. */
export interface TavilySearchOptions {
  /** Defaults to `"basic"`. */
  searchDepth?: TavilySearchDepth;
  /** Maximum number of results to return. Defaults to 5. */
  maxResults?: number;
}

/**
 * Web search and content extraction using the Tavily API.
 * TypeScript counterpart of appdevcommons (Python) `TavilyService`.
 *
 * @example
 * import { tavily } from "@tavily/core";
 * const client = tavily({ apiKey: "..." });
 * const results = await TavilyService.search("latest AI news", client);
 * const markdown = await TavilyService.extract("https://example.com", client);
 */
export class TavilyService {
  /** Runs a web search and returns the client's response unchanged. */
  static async search<SearchResponse>(
    query: string,
    tavilyClient: TavilyClient<SearchResponse>,
    { searchDepth = "basic", maxResults = 5 }: TavilySearchOptions = {},
  ): Promise<SearchResponse> {
    return tavilyClient.search(query, { searchDepth, maxResults });
  }

  /** The content of the page at `url` as markdown. Throws if Tavily could not extract it. */
  static async extract(url: string, tavilyClient: TavilyClient): Promise<string> {
    const response = await tavilyClient.extract([url], { format: "markdown" });
    const page = response.results[0];
    if (!page) {
      const reason = response.failedResults?.[0]?.error ?? "unknown error";
      throw new Error(`Tavily could not extract content from ${url}: ${reason}`);
    }
    return page.rawContent;
  }
}
