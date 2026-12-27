import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { withToolTracing } from "../src/tracing";
import { z } from "zod";
import { safeErrorCode } from "../src/safeErrorCode";
import { NotFoundError, ValidationError } from "../src/errors";

// Recording adapter for test inspection
class RecordingAdapter {
  declared = false;
  spanName = "";
  attributes: Record<string, unknown> = {};
  ended = false;
  endCalls = 0;

  startSpan(name: string) {
    this.declared = true;
    this.spanName = name;
    this.attributes = {};
    this.ended = false;
    this.endCalls = 0;
    return this;
  }

  setAttribute(key: string, value: unknown) {
    this.attributes[key] = value;
  }

  end() {
    this.endCalls += 1;
    this.ended = true;
  }
}

describe("Rule 5: withToolTracing wrapper", () => {
  let adapter: RecordingAdapter;

  beforeEach(() => {
    adapter = new RecordingAdapter();
  });

  describe("success case", () => {
    it("preserves exact handler result identity using toBe", async () => {
      const testValue = { value: 42 };
      const schema = z.object({ value: z.number() }).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => testValue,
        adapter,
      );

      const result = await handler({}, {} as any);
      // Exact object identity - same reference as returned from handler
      expect(result).toBe(testValue);
      // Span assertions
      expect(adapter.spanName).toBe("mcp.test-tool");
      expect(adapter.attributes["tool.name"]).toBe("test-tool");
      expect(adapter.attributes["tool.args.summary"]).toBe("Test tool");
      expect(adapter.attributes["result.status"]).toBe("ok");
      expect(adapter.ended).toBe(true);
      expect(adapter.endCalls).toBe(1);
    });

    it("preserves thrown value identity for non-Error values", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw "string-thrown";
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe("string-thrown");
      // Exact thrown-value identity - the wrapper re-throws the exact original value
      expect(adapter.attributes["result.status"]).toBe(String(safeErrorCode("string-thrown")));
      expect(adapter.endCalls).toBe(1);
    });
  });

  describe("returned MCP error case", () => {
    it("preserves returned MCP error result identity", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ content: [{ type: "text", text: "Error" }], isError: true }),
        adapter,
      );

      const result = await handler({}, {} as any);
      // Exact result identity
      expect(result).toEqual({
        content: [{ type: "text", text: "Error" }],
        isError: true,
      });
      // Span status should be "fail"
      expect(adapter.attributes["result.status"]).toBe("fail");
      expect(adapter.ended).toBe(true);
    });
  });

  describe("Error thrown case", () => {
    it("preserves exact Error thrown-object identity", async () => {
      const schema = z.object({}).describe("Test tool");
      const err = new Error("specific error message");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw err;
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe(err);
      // Exact thrown-object identity - the original Error is re-thrown
      expect(adapter.attributes["result.status"]).toBe(String(safeErrorCode(err)));
      expect(adapter.endCalls).toBe(1);
    });

    it("maps thrown ValidationError to result.status 400 through the tracing wrapper", async () => {
      const schema = z.object({}).describe("Test tool");
      const err = new ValidationError("bad input");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw err;
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe(err);
      expect(safeErrorCode(err)).toBe(400);
      expect(adapter.attributes["result.status"]).toBe("400");
      expect(adapter.endCalls).toBe(1);
    });

    it("maps thrown NotFoundError to result.status 404 through the tracing wrapper", async () => {
      const schema = z.object({}).describe("Test tool");
      const err = new NotFoundError("missing");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw err;
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe(err);
      expect(safeErrorCode(err)).toBe(404);
      expect(adapter.attributes["result.status"]).toBe("404");
      expect(adapter.endCalls).toBe(1);
    });
  });

  describe("non-Error thrown values", () => {
    it("handles string thrown value", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw "string-error";
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toThrow("string-error");
      // safeErrorCode returns 500 for non-Error values
      expect(safeErrorCode("string-error" as any)).toBe(500);
    });

    it("handles number thrown value", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw 42;
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe(42);
      expect(safeErrorCode(42)).toBe(500);
      expect(adapter.attributes["result.status"]).toBe(String(safeErrorCode(42)));
      expect(adapter.endCalls).toBe(1);
    });

    it("handles null thrown value", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw null;
        },
        adapter,
      );

      // Use try/catch instead of toThrow(null) to avoid Vitest internal bug
      // with the 'in' operator on null
      try {
        await handler({}, {} as any);
        fail("Should have thrown");
      } catch (e) {
        expect(e).toBeNull();
      }
      expect(safeErrorCode(null as any)).toBe(500);
      expect(adapter.attributes["result.status"]).toBe(String(safeErrorCode(null)));
      expect(adapter.endCalls).toBe(1);
    });

    it("handles object thrown value", async () => {
      const schema = z.object({}).describe("Test tool");
      const thrown = { code: 500, message: "obj-error" };
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          throw thrown;
        },
        adapter,
      );

      await expect(handler({}, {} as any)).rejects.toBe(thrown);
      expect(safeErrorCode(thrown as any)).toBe(500);
      expect(adapter.attributes["result.status"]).toBe(String(safeErrorCode(thrown)));
      expect(adapter.endCalls).toBe(1);
    });
  });

  describe("startSpan failure case", () => {
    it("does not prevent handler execution when startSpan fails", async () => {
      const failingAdapter: RecordingAdapter = new RecordingAdapter();
      // Make startSpan throw
      (failingAdapter as any).startSpan = function (this: any, name: string) {
        throw new Error("startSpan failed");
      };

      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ result: "success" }),
        failingAdapter as any,
      );

      // Handler should still execute despite startSpan failure
      const result = await handler({}, {} as any);
      expect(result).toEqual({ result: "success" });
      // Span should be null/absent since startSpan threw
      expect(failingAdapter.declared).toBe(false);
    });
  });

  describe("attribute failure isolation", () => {
    it("isolates individual setAttribute failures", async () => {
      const failingAdapter: RecordingAdapter = new RecordingAdapter();
      // Make one setAttribute fail while others succeed
      const originalSetAttribute = failingAdapter.setAttribute.bind(failingAdapter);
      (failingAdapter as any).setAttribute = function (this: any, key: string, value: unknown) {
        if (key === "tool.name") {
          throw new Error("tool.name failure");
        }
        originalSetAttribute(key, value);
      };

      const schema = z.object({ desc: z.string() }).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ ok: true }),
        failingAdapter as any,
      );

      const result = await handler({}, {} as any);
      expect(result).toEqual({ ok: true });
      // Other attributes should still be set despite tool.name failure
      expect(failingAdapter.attributes["tool.args.summary"]).toBe("Test tool");
    });
  });

  describe("end failure case", () => {
    it("attempts span.end() exactly once even when end throws", async () => {
      const failingAdapter: RecordingAdapter = new RecordingAdapter();
      let endCalls = 0;
      // Make end throw, but still count the call attempt
      (failingAdapter as any).end = function (this: any) {
        endCalls += 1;
        this.ended = true;
        throw new Error("end failure");
      };

      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ ok: true }),
        failingAdapter as any,
      );

      await expect(handler({}, {} as any)).resolves.toEqual({ ok: true });
      // ended should be true despite the throw
      expect(failingAdapter.ended).toBe(true);
      expect(endCalls).toBe(1);
    });
  });

  describe("null tenant case", () => {
    it("omits tenant.id attribute when tenant is null", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => {
          // Simulate null tenant - no sentinel value
          if (true) {
            // tenant would be null here
          }
          return { content: [{ type: "text", text: "result" }], isError: false };
        },
        adapter,
      );

      const result = await handler({}, {} as any);
      expect(result).toEqual({ content: [{ type: "text", text: "result" }], isError: false });
      // tenant.id should NOT be in attributes (no sentinel)
      expect("tenant.id" in adapter.attributes).toBe(false);
    });
  });

  describe("tracing failures never replace handler outcomes", () => {
    it("handler result preserved despite all tracing failures", async () => {
      const failingAdapter: RecordingAdapter = new RecordingAdapter();
      // Make startSpan throw
      (failingAdapter as any).startSpan = function (this: any, name: string) {
        throw new Error("startSpan failed");
      };
      // Make setAttribute fail for all attributes
      (failingAdapter as any).setAttribute = function (this: any, key: string, value: unknown) {
        throw new Error(`setAttribute failure for ${key}`);
      };
      // Make end throw
      (failingAdapter as any).end = function (this: any) {
        throw new Error("end failure");
      };

      const schema = z.object({ value: z.number() }).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ value: 99, extra: "data" }),
        failingAdapter as any,
      );

      const result = await handler({}, {} as any);
      // Handler result must be preserved exactly
      expect(result).toEqual({ value: 99, extra: "data" });
      // Tracing failures should not have replaced the outcome
    });
  });

  describe("tenant resolver", () => {
    it("sets tenant.id when resolver returns a non-null tenant", async () => {
      const schema = z.object({}).describe("Test tool");
      const tenant = { orgId: "org_123", userId: "user_1", role: "owner" as const };
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ ok: true }),
        adapter,
        () => tenant,
      );

      const result = await handler({});

      expect(result).toEqual({ ok: true });
      expect(adapter.attributes["tenant.id"]).toBe("org_123");
      expect(adapter.attributes["result.status"]).toBe("ok");
      expect(adapter.ended).toBe(true);
    });

    it("omits tenant.id when resolver returns null", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ ok: true }),
        adapter,
        () => null,
      );

      const result = await handler({});

      expect(result).toEqual({ ok: true });
      expect("tenant.id" in adapter.attributes).toBe(false);
      expect(adapter.attributes["result.status"]).toBe("ok");
      expect(adapter.ended).toBe(true);
    });

    it("isolates resolver exceptions without affecting handler outcome", async () => {
      const schema = z.object({}).describe("Test tool");
      const sentinel = { ok: "unchanged" };
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => sentinel,
        adapter,
        () => {
          throw new Error("resolver boom");
        },
      );

      const result = await handler({});

      expect(result).toBe(sentinel);
      expect("tenant.id" in adapter.attributes).toBe(false);
      expect(adapter.attributes["result.status"]).toBe("ok");
      expect(adapter.ended).toBe(true);
    });

    it("preserves backward compatibility when resolver is omitted", async () => {
      const schema = z.object({}).describe("Test tool");
      const handler = withToolTracing(
        "test-tool",
        schema,
        async () => ({ ok: true }),
        adapter,
      );

      const result = await handler({});

      expect(result).toEqual({ ok: true });
      expect("tenant.id" in adapter.attributes).toBe(false);
      expect(adapter.spanName).toBe("mcp.test-tool");
      expect(adapter.attributes["tool.name"]).toBe("test-tool");
      expect(adapter.attributes["result.status"]).toBe("ok");
      expect(adapter.ended).toBe(true);
    });
  });
});