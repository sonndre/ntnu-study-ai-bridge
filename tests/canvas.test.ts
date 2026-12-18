import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import { CanvasReadOnlyClient, assertCanvasReadOnly, parseLinkHeader, sortCanvasModuleItems, sortCanvasModules } from "../src/canvas/client.js";
import { CanvasAuthenticationError, CanvasError, CanvasReadOnlyViolation } from "../src/canvas/errors.js";
import { looksLikeAuthenticationHtml } from "../src/content/html.js";

function mockClient(results: Array<Record<string, unknown>>): CanvasReadOnlyClient {
  const evaluate = vi.fn();
  for (const result of results) evaluate.mockResolvedValueOnce(result);
  const page = { evaluate } as unknown as Page;
  const context = {} as BrowserContext;
  return new CanvasReadOnlyClient(context, page, "https://canvas.example.edu");
}

const jsonResult = (data: unknown, link?: string) => ({
  status: 200,
  statusText: "OK",
  url: "https://canvas.example.edu/api/v1/courses",
  redirected: false,
  headers: { "content-type": "application/json", ...(link ? { link } : {}) },
  text: JSON.stringify(data)
});

describe("Canvas read-only client", () => {
  it("parses opaque pagination Link headers", () => {
    const parsed = parseLinkHeader('<https://canvas.example.edu/api/v1/courses?page=opaque1>; rel="current", <https://canvas.example.edu/api/v1/courses?page=opaque2>; rel="next"');
    expect(parsed.next).toContain("opaque2");
  });

  it("follows Canvas pagination until the next relation disappears", async () => {
    const client = mockClient([
      jsonResult([{ id: 1 }], '<https://canvas.example.edu/api/v1/courses?page=opaque2>; rel="next"'),
      jsonResult([{ id: 2 }])
    ]);
    await expect(client.paginate<{ id: number }>("/api/v1/courses")).resolves.toEqual([{ id: 1 }, { id: 2 }]);
  });

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    it(`rejects Canvas ${method}`, () => {
      expect(() => assertCanvasReadOnly(method)).toThrow(CanvasReadOnlyViolation);
    });
  }

  it("detects authentication HTML returned with HTTP 200", () => {
    expect(looksLikeAuthenticationHtml('<html><form id="login"><input type="password"></form></html>', "https://canvas.example.edu/login")).toBe(true);
  });

  it("treats a login page as an expired Canvas session", async () => {
    const client = mockClient([{
      status: 200,
      statusText: "OK",
      url: "https://idp.example.edu/login",
      redirected: true,
      headers: { "content-type": "text/html" },
      text: '<html><form id="login"><input type="password"></form></html>'
    }]);
    await expect(client.requestJson("/api/v1/courses")).rejects.toBeInstanceOf(CanvasAuthenticationError);
  });

  it("distinguishes a forbidden course component from an expired session", async () => {
    const client = mockClient([{
      status: 403,
      statusText: "Forbidden",
      url: "https://canvas.example.edu/api/v1/courses/1/files",
      redirected: false,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ errors: [{ message: "unauthorized" }] })
    }]);
    const error = await client.requestJson("/api/v1/courses/1/files").catch((caught) => caught);
    expect(error).toBeInstanceOf(CanvasError);
    expect(error).not.toBeInstanceOf(CanvasAuthenticationError);
  });

  it("does not forward Canvas cookies to a redirected file CDN", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(Response.redirect("https://synthetic.canvas-user-content.com/file.pdf", 302))
      .mockResolvedValueOnce(new Response(Buffer.from("PDF"), { headers: { "content-type": "application/pdf" } }));
    vi.stubGlobal("fetch", get);
    try {
      const context = { cookies: vi.fn().mockResolvedValue([{ name: "example", value: "fixture" }]) } as unknown as BrowserContext;
      const client = new CanvasReadOnlyClient(context, {} as Page, "https://canvas.example.edu");
      const result = await client.requestBinary("/files/1/download");
      expect(Buffer.from(result.data).toString()).toBe("PDF");
      expect(get.mock.calls[0]?.[1]?.headers.cookie).toBe("example=fixture");
      expect(get.mock.calls[1]?.[1]?.headers.cookie).toBeUndefined();
      expect(get.mock.calls[1]?.[1]?.headers.referer).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves exact module and module-item position ordering", () => {
    expect(sortCanvasModules([{ id: 4, position: 2 }, { id: 3, position: 1 }]).map((item) => item.id)).toEqual([3, 4]);
    expect(sortCanvasModuleItems([{ id: 8, position: 2, indent: 0 }, { id: 7, position: 1, indent: 2 }]).map((item) => item.id)).toEqual([7, 8]);
  });
});
