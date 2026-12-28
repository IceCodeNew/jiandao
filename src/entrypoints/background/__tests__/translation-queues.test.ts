import type { ProviderConfig } from "@/types/config/provider"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_CONFIG } from "@/utils/constants/config"

const onMessageMock = vi.fn()
const ensureInitializedConfigMock = vi.fn()
const executeTranslateMock = vi.fn()
const generateArticleSummaryMock = vi.fn()
const articleSummaryCacheGetMock = vi.fn()
const articleSummaryCachePutMock = vi.fn()
const translationCacheGetMock = vi.fn()
const translationCachePutMock = vi.fn()

vi.mock("@/utils/message", () => ({
  onMessage: onMessageMock,
}))

vi.mock("../config", () => ({
  ensureInitializedConfig: ensureInitializedConfigMock,
}))

vi.mock("@/utils/host/translate/execute-translate", () => ({
  executeTranslate: executeTranslateMock,
}))

vi.mock("@/utils/content/summary", () => ({
  generateArticleSummary: generateArticleSummaryMock,
}))

vi.mock("@/utils/db/cache-db", () => ({
  cacheDb: {
    articleSummaryCache: {
      get: articleSummaryCacheGetMock,
      put: articleSummaryCachePutMock,
    },
    translationCache: {
      get: translationCacheGetMock,
      put: translationCachePutMock,
    },
  },
}))

function getRegisteredMessageHandler(name: string) {
  const registration = onMessageMock.mock.calls.find(call => call[0] === name)
  if (!registration) {
    throw new Error(`Message handler not registered: ${name}`)
  }
  return registration[1] as (message: { data: Record<string, unknown> }) => Promise<unknown>
}

const llmProvider: ProviderConfig = {
  id: "openai-default",
  name: "OpenAI",
  provider: "openai",
  enabled: true,
  apiKey: "sk-test",
  model: "gpt-5-mini",
}

describe("translation queue helpers", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()

    ensureInitializedConfigMock.mockResolvedValue({
      ...DEFAULT_CONFIG,
      translate: {
        ...DEFAULT_CONFIG.translate,
        enableAIContentAware: true,
      },
    })

    executeTranslateMock.mockResolvedValue("translated text")
    generateArticleSummaryMock.mockResolvedValue("Generated summary")
    articleSummaryCacheGetMock.mockResolvedValue(undefined)
    articleSummaryCachePutMock.mockResolvedValue(undefined)
    translationCacheGetMock.mockResolvedValue(undefined)
    translationCachePutMock.mockResolvedValue(undefined)
  })

  it("passes webpage context through the translation queue without generating a new summary", async () => {
    const { setUpWebPageTranslationQueue } = await import("../translation-queues")
    await setUpWebPageTranslationQueue()

    const handler = getRegisteredMessageHandler("enqueueTranslateRequest")
    const result = await handler({
      data: {
        text: "hello",
        langConfig: DEFAULT_CONFIG.language,
        providerConfig: llmProvider,
        scheduleAt: Date.now(),
        hash: "webpage-hash",
        webTitle: "Page title",
        webDescription: "Page description",
        webContent: "Page body",
        webSummary: "Ready summary",
      },
    })

    expect(result).toBe("translated text")
    expect(generateArticleSummaryMock).not.toHaveBeenCalled()
    expect(executeTranslateMock).toHaveBeenCalledWith(
      "hello",
      DEFAULT_CONFIG.language,
      llmProvider,
      expect.any(Function),
      expect.objectContaining({
        context: {
          webTitle: "Page title",
          webDescription: "Page description",
          webContent: "Page body",
          webSummary: "Ready summary",
        },
      }),
    )
  })

  it("returns cached translations unchanged", async () => {
    translationCacheGetMock.mockResolvedValueOnce({
      key: "webpage-hash",
      translation: "L&#39;Iran chiama &quot;Dichiarazione&quot; &lt;span&gt;",
    })

    const { setUpWebPageTranslationQueue } = await import("../translation-queues")
    await setUpWebPageTranslationQueue()

    const handler = getRegisteredMessageHandler("enqueueTranslateRequest")
    const result = await handler({
      data: {
        text: "hello",
        langConfig: DEFAULT_CONFIG.language,
        providerConfig: llmProvider,
        scheduleAt: Date.now(),
        hash: "webpage-hash",
      },
    })

    expect(result).toBe("L&#39;Iran chiama &quot;Dichiarazione&quot; &lt;span&gt;")
    expect(executeTranslateMock).not.toHaveBeenCalled()
    expect(translationCachePutMock).not.toHaveBeenCalled()
  })

  it("exposes webpage summary generation as a separate background handler", async () => {
    const { setUpWebPageTranslationQueue } = await import("../translation-queues")
    await setUpWebPageTranslationQueue()

    const handler = getRegisteredMessageHandler("getOrGenerateWebPageSummary")
    const result = await handler({
      data: {
        webTitle: "Page title",
        webContent: "page body",
        providerConfig: llmProvider,
      },
    })

    expect(result).toBe("Generated summary")
    expect(generateArticleSummaryMock).toHaveBeenCalledWith(
      "Page title",
      "page body",
      llmProvider,
      expect.any(AbortSignal),
    )
  })

  it("runs webpage summary requests ahead of already-queued paragraph translations", async () => {
    const localProvider: ProviderConfig = {
      ...llmProvider,
      id: "local-http",
      provider: "openai-compatible",
      baseURL: "http://127.0.0.1:3425/v1",
    }
    const resolvers: Array<(value: string) => void> = []
    const started: string[] = []
    let releaseRest = false
    executeTranslateMock.mockImplementation((text: string) => {
      started.push(`translate:${text}`)
      if (releaseRest)
        return Promise.resolve(`done:${text}`)
      return new Promise<string>(resolve => resolvers.push(resolve))
    })
    generateArticleSummaryMock.mockImplementation(async () => {
      started.push("summary")
      return "Fast summary"
    })

    const { setUpWebPageTranslationQueue } = await import("../translation-queues")
    await setUpWebPageTranslationQueue()

    const enqueueTranslate = getRegisteredMessageHandler("enqueueTranslateRequest")
    const getSummary = getRegisteredMessageHandler("getOrGenerateWebPageSummary")
    const now = Date.now()

    // Fill all 6 HTTP/1.1 connection slots plus 1 queued paragraph (distinct context keeps each in its own batch).
    const paragraphs = Array.from({ length: 7 }, (_, i) => enqueueTranslate({
      data: {
        text: `p${i}`,
        langConfig: DEFAULT_CONFIG.language,
        providerConfig: localProvider,
        scheduleAt: now + i,
        hash: `hash-${i}`,
        webTitle: `Title ${i}`,
      },
    }))

    // Wait for batchDelay (100ms) so all 7 batches enter the RequestQueue (6 in-flight, p6 waiting).
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(started).toHaveLength(6)

    const summaryPromise = getSummary({
      data: {
        webTitle: "New page",
        webContent: "New page content",
        providerConfig: localProvider,
      },
    })
    // Allow summary hashing + cache lookup to enqueue into RequestQueue before freeing a slot.
    await new Promise(resolve => setTimeout(resolve, 20))

    // Free one slot: the summary should take it before the waiting paragraph p6.
    resolvers[0]("t0")
    await expect(summaryPromise).resolves.toBe("Fast summary")
    expect(started[6]).toBe("summary")

    // Finish remaining paragraphs so no promises leak.
    releaseRest = true
    for (const resolve of resolvers.slice(1))
      resolve("done")
    await Promise.all(paragraphs)
  })
})
