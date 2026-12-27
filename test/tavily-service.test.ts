import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { TavilyService, type TavilyExtractResponse } from "../dist/index.js";

function fakeTavily(extractResponse: TavilyExtractResponse = { results: [] }) {
  return {
    search: mock.fn(async (_query: string, _options: object) => ({ results: [{ title: "result 1" }] })),
    extract: mock.fn(async (_urls: string[], _options: object) => extractResponse),
  };
}

test("search returns the Tavily response", async () => {
  const response = await TavilyService.search("test query", fakeTavily());
  assert.deepEqual(response, { results: [{ title: "result 1" }] });
});

test("search uses the default options", async () => {
  const client = fakeTavily();
  await TavilyService.search("test query", client);
  assert.equal(client.search.mock.callCount(), 1);
  assert.deepEqual(client.search.mock.calls[0].arguments, ["test query", { searchDepth: "basic", maxResults: 5 }]);
});

test("search passes custom options", async () => {
  const client = fakeTavily();
  await TavilyService.search("test query", client, { searchDepth: "advanced", maxResults: 10 });
  assert.deepEqual(client.search.mock.calls[0].arguments, ["test query", { searchDepth: "advanced", maxResults: 10 }]);
});

test("extract returns the raw markdown content of a page", async () => {
  const client = fakeTavily({ results: [{ rawContent: "# Page content" }] });
  assert.equal(await TavilyService.extract("https://example.com", client), "# Page content");
  assert.deepEqual(client.extract.mock.calls[0].arguments, [["https://example.com"], { format: "markdown" }]);
});

test("extract throws with the failure reason when there is one", async () => {
  const client = fakeTavily({ results: [], failedResults: [{ error: "invalid URL" }] });
  await assert.rejects(TavilyService.extract("https://bad-url.com", client), /https:\/\/bad-url\.com: invalid URL/);
});

test("extract throws with an unknown error when there is no failure reason", async () => {
  await assert.rejects(TavilyService.extract("https://example.com", fakeTavily()), /unknown error/);
});
