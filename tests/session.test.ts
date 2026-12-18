import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { BrowserContext, Cookie } from "playwright-core";
import { appPaths, ensureAppDirectories } from "../src/paths.js";
import { restoreCanvasSession, saveCanvasSession } from "../src/canvas/session.js";

const canvasCookie: Cookie = {
  name: "canvas_session",
  value: "top-secret-fixture-value",
  domain: ".canvas.example.edu",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
};

describe.skipIf(process.platform !== "win32")("encrypted Canvas session", () => {
  it("survives a browser restart without storing plaintext cookies", async () => {
    const root = path.join(os.tmpdir(), `ntnu-session-${crypto.randomUUID()}`);
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const paths = appPaths(root);
    await ensureAppDirectories(paths);

    const savingContext = {
      cookies: async () => [
        canvasCookie,
        { ...canvasCookie, name: "unrelated", domain: ".example.com", value: "do-not-restore" },
      ],
    } as unknown as BrowserContext;
    await saveCanvasSession(savingContext, paths, "https://canvas.example.edu");

    const encrypted = await readFile(path.join(paths.browserProfile, "canvas-session.dpapi"));
    expect(encrypted.toString("utf8")).not.toContain(canvasCookie.value);

    let restored: Cookie[] = [];
    const restoringContext = {
      addCookies: async (cookies: Cookie[]) => { restored = cookies; },
    } as unknown as BrowserContext;
    await expect(restoreCanvasSession(restoringContext, paths, "https://canvas.example.edu")).resolves.toBe(true);
    expect(restored).toEqual([canvasCookie]);
  });
});
