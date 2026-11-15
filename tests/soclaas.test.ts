import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  LlmSession,
  TransientLlmError,
  createLiveTransport,
  createSoclaasTransport,
  loadLlmConfig,
  redact,
  toProviderJsonSchema,
} from "../src/services/llm.ts";
import { LlmRequestError, MissingCredentialsError } from "../src/utils/errors.ts";

const Schema = z.object({ answer: z.number().int().min(1).max(5) }).strict();
const env = { SOCLAAS_API_KEY: "clsk_test_SECRET", SOCLAAS_BASE_URL: "https://example.test/v1/" };
const config = () => loadLlmConfig({ LLM_PROVIDER: "soclaas" });
const req = { stage: "analyze-jobs", system: "sys", user: "usr", schema: Schema };

function fakeFetch(status: number, body: unknown, capture?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    if (capture) Object.assign(capture, { url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const completion = (content: string, finish = "stop") => ({
  model: "qwen3.8:27b",
  choices: [{ message: { content, refusal: null }, finish_reason: finish }],
  usage: { prompt_tokens: 100, completion_tokens: 50 },
});

describe("SoCLaaS provider config", () => {
  it("defaults to qwen3.8:27b for soclaas and keeps claude for anthropic", () => {
    expect(config().model).toBe("qwen3.8:27b");
    expect(config().provider).toBe("soclaas");
    expect(loadLlmConfig({}).provider).toBe("anthropic");
  });

  it("requires SOCLAAS_API_KEY", () => {
    expect(() => createSoclaasTransport(config(), {})).toThrow(MissingCredentialsError);
    expect(() => createLiveTransport(config(), {})).toThrow(/SOCLAAS_API_KEY/);
  });

  it("redacts SoCLaaS keys", () => {
    expect(redact("key clsk_abc123XYZ failed", {})).not.toContain("abc123XYZ");
    expect(redact("token clsk_test_SECRET", env)).not.toContain("SECRET");
  });
});

describe("createSoclaasTransport", () => {
  it("sends an OpenAI-style request with a JSON schema and maps the response", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const t = createSoclaasTransport(config(), env, fakeFetch(200, completion('{"answer": 3}'), capture));
    const out = await t(req, config());
    expect(capture.url).toBe("https://example.test/v1/chat/completions");
    const body = JSON.parse(String(capture.init!.body));
    expect(body.model).toBe("qwen3.8:27b");
    expect(body.reasoning_effort).toBe("medium");
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.schema.properties.answer).toBeDefined();
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect((capture.init!.headers as Record<string, string>).Authorization).toBe("Bearer clsk_test_SECRET");
    expect(out).toEqual({ text: '{"answer": 3}', stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 50 }, model: "qwen3.8:27b" });
  });

  it("omits reasoning_effort when effort is not set", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const c = { ...config(), effort: null };
    await createSoclaasTransport(c, env, fakeFetch(200, completion('{"answer": 1}'), capture))(req, c);
    expect(JSON.parse(String(capture.init!.body)).reasoning_effort).toBeUndefined();
  });

  it("maps finish reasons for truncation and refusal", async () => {
    const t1 = createSoclaasTransport(config(), env, fakeFetch(200, completion('{"ans', "length")));
    expect((await t1(req, config())).stopReason).toBe("max_tokens");
    const t2 = createSoclaasTransport(config(), env, fakeFetch(200, completion("", "content_filter")));
    expect((await t2(req, config())).stopReason).toBe("refusal");
  });

  it("classifies HTTP errors: 429/5xx transient, 401 credentials, 400 fatal", async () => {
    await expect(createSoclaasTransport(config(), env, fakeFetch(503, "busy"))(req, config())).rejects.toBeInstanceOf(TransientLlmError);
    await expect(createSoclaasTransport(config(), env, fakeFetch(429, "slow down"))(req, config())).rejects.toBeInstanceOf(TransientLlmError);
    await expect(createSoclaasTransport(config(), env, fakeFetch(401, "no"))(req, config())).rejects.toThrow(/credentials/);
    await expect(createSoclaasTransport(config(), env, fakeFetch(400, "bad model"))(req, config())).rejects.toBeInstanceOf(LlmRequestError);
  });

  it("treats network failures as transient and unexpected shapes as errors", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(createSoclaasTransport(config(), env, failing)(req, config())).rejects.toBeInstanceOf(TransientLlmError);
    await expect(createSoclaasTransport(config(), env, fakeFetch(200, { nope: true }))(req, config())).rejects.toThrow(/unexpected/);
  });

  it("works end to end through LlmSession with retries and Zod validation", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls++;
      if (calls === 1) return new Response("overloaded", { status: 503 });
      if (calls === 2) return new Response(JSON.stringify(completion('{"answer": 9}')));
      return new Response(JSON.stringify(completion('{"answer": 4}')));
    }) as unknown as typeof fetch;
    const s = new LlmSession(config(), createSoclaasTransport(config(), env, flaky), { logger: () => {}, sleep: async () => {} });
    await expect(s.generate("stage", Schema, "s", "u")).resolves.toEqual({ answer: 4 });
    expect(calls).toBe(3); // 1 transient retry + 1 schema-invalid (answer 9 > max 5) re-attempt
    expect(s.usageSummary()).toMatchObject({ input_tokens: 200, output_tokens: 100 });
  });

  describe("structured-output fallback", () => {
    const backendError = '{"error":{"message":"Structured output processing only supports one backend per engine."}}';
    function recorder() {
      const bodies: Record<string, unknown>[] = [];
      const f = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        if (body.response_format) return new Response(backendError, { status: 400 });
        return new Response(JSON.stringify(completion('{"answer": 2}')));
      }) as unknown as typeof fetch;
      return { bodies, f };
    }

    it("auto: switches to schema-in-prompt mode and stays there", async () => {
      const { bodies, f } = recorder();
      const t = createSoclaasTransport(config(), env, f);
      const first = await t(req, config());
      expect(first.note).toMatch(/schema-in-prompt/);
      expect(first.text).toBe('{"answer": 2}');
      const second = await t(req, config());
      expect(second.note).toBeUndefined();
      expect(bodies.map((b) => Boolean(b.response_format))).toEqual([true, false, false]);
      const sys = (bodies[1]!.messages as { content: string }[])[0]!.content;
      expect(sys).toContain("JSON Schema");
      expect(sys).toContain('"answer"');
    });

    it("schema: fails clearly instead of falling back", async () => {
      const { f } = recorder();
      const t = createSoclaasTransport(config(), { ...env, SOCLAAS_STRUCTURED_OUTPUT: "schema" }, f);
      await expect(t(req, config())).rejects.toThrow(/rejected schema-constrained output/);
    });

    it("prompt: never sends response_format", async () => {
      const { bodies, f } = recorder();
      await createSoclaasTransport(config(), { ...env, SOCLAAS_STRUCTURED_OUTPUT: "prompt" }, f)(req, config());
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.response_format).toBeUndefined();
    });

    it("rejects invalid settings", () => {
      expect(() => createSoclaasTransport(config(), { ...env, SOCLAAS_STRUCTURED_OUTPUT: "magic" })).toThrow(/SOCLAAS_STRUCTURED_OUTPUT/);
    });

    it("logs the fallback note through LlmSession", async () => {
      const { f } = recorder();
      const logs: string[] = [];
      const s = new LlmSession(config(), createSoclaasTransport(config(), env, f), { logger: (m) => logs.push(m), sleep: async () => {} });
      await s.generate("analyze-jobs", Schema, "s", "u");
      expect(logs.join("\n")).toMatch(/note: SoCLaaS rejected/);
      expect(s.callRecords[0]!.note).toMatch(/schema-in-prompt/);
    });
  });

  it("produces a JSON schema without the $schema key", () => {
    const js = toProviderJsonSchema(Schema);
    expect(js.$schema).toBeUndefined();
    expect(js.type).toBe("object");
  });
});
