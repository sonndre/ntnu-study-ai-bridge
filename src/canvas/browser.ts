import { access, rm } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import type { BrowserContext, Page } from "playwright-core";
import type { Logger } from "pino";
import type { AppPaths } from "../paths.js";
import { ensureAppDirectories } from "../paths.js";
import { CanvasAuthenticationError, CanvasError, CanvasNetworkError } from "./errors.js";
import { parseCanvasJson } from "./client.js";
import { restoreCanvasSession, saveCanvasSession } from "./session.js";

const WINDOWS_BROWSER_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
];

async function exists(filename: string): Promise<boolean> {
  try {
    await access(filename, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findBrowserExecutable(): Promise<string | undefined> {
  const configured = process.env.NTNU_STUDY_AI_CHROME;
  if (configured) {
    if (!(await exists(configured))) throw new Error("NTNU_STUDY_AI_CHROME does not point to an executable");
    return path.resolve(configured);
  }
  if (process.platform === "win32") {
    for (const candidate of WINDOWS_BROWSER_PATHS) if (await exists(candidate)) return candidate;
  }
  const { chromium } = await import("playwright-core");
  const bundled = chromium.executablePath();
  return (await exists(bundled)) ? bundled : undefined;
}

export async function launchCanvasContext(
  paths: AppPaths,
  options: { headless: boolean; logger?: Logger }
): Promise<BrowserContext> {
  await ensureAppDirectories(paths);
  const executablePath = await findBrowserExecutable();
  if (!executablePath) {
    throw new Error("Chrome/Chromium was not found. Install Chrome or set NTNU_STUDY_AI_CHROME to its executable path.");
  }
  options.logger?.debug({ headless: options.headless }, "launching dedicated Canvas browser profile");
  const { chromium } = await import("playwright-core");
  return chromium.launchPersistentContext(paths.browserProfile, {
    executablePath,
    headless: options.headless,
    viewport: null,
    acceptDownloads: false,
    serviceWorkers: options.headless ? "block" : "allow",
    locale: "nb-NO",
    timezoneId: "Europe/Oslo"
  }).catch(() => {
    throw new CanvasError("Cannot open the dedicated browser profile. Close other bridge windows and check NTNU_STUDY_AI_CHROME.");
  });
}

function canvasOrigin(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new CanvasError("Set canvasBaseUrl to the HTTPS origin of your Canvas instance.");
  }
  return url.origin;
}

async function probeAuthentication(context: BrowserContext, baseUrl: string): Promise<boolean> {
  const url = canvasOrigin(baseUrl) + "/api/v1/users/self/profile";
  // Use the context's GET without navigating to an SSO page on every poll.
  const response = await context.request.get(url, {
    headers: { accept: "application/json+canvas-string-ids" }, maxRedirects: 0, timeout: 20_000
  }).catch(() => { throw new CanvasNetworkError(); });
  try {
    if (response.status() >= 500 || response.status() === 429) throw new CanvasError("Canvas temporarily unavailable. Retry later.", response.status());
    if (response.status() !== 200) return false;
    const contentType = response.headers()["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("json")) return false;
    const body = parseCanvasJson<{ id?: unknown } | null>(await response.text());
    return body?.id != null;
  } finally {
    await response.dispose().catch(() => undefined);
  }
}

export async function interactiveLogin(
  paths: AppPaths,
  baseUrl: string,
  logger?: Logger,
  timeoutMs = 15 * 60_000,
  onBrowserOpened?: () => void
): Promise<void> {
  canvasOrigin(baseUrl);
  const context = await launchCanvasContext(paths, { headless: false, logger });
  try {
    await restoreCanvasSession(context, paths, baseUrl).catch(() => false);
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => { throw new CanvasNetworkError(); });
    onBrowserOpened?.();
    process.stderr.write("Log in to NTNU through FEIDE in the browser. Credentials and 2FA stay in the browser.\n");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (context.pages().length === 0) throw new CanvasAuthenticationError("Login browser was closed before Canvas authentication completed");
      if (await probeAuthentication(context, baseUrl)) {
        await saveCanvasSession(context, paths, baseUrl);
        logger?.info("Canvas authentication confirmed; dedicated browser session retained");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new CanvasAuthenticationError("Timed out waiting for FEIDE login. Run the login command again.");
  } finally {
    await context.close().catch(() => undefined);
  }
}

export async function checkCanvasAuthentication(paths: AppPaths, baseUrl: string, logger?: Logger): Promise<boolean> {
  canvasOrigin(baseUrl);
  let context: BrowserContext | undefined;
  try {
    context = await launchCanvasContext(paths, { headless: true, logger });
    await restoreCanvasSession(context, paths, baseUrl).catch(() => false);
    const authenticated = await probeAuthentication(context, baseUrl);
    if (authenticated) await saveCanvasSession(context, paths, baseUrl);
    return authenticated;
  } finally {
    await context?.close().catch(() => undefined);
  }
}

export async function logoutCanvas(paths: AppPaths): Promise<void> {
  const profile = path.resolve(paths.browserProfile);
  if (!profile.startsWith(`${path.resolve(paths.root)}${path.sep}`)) throw new Error("Refusing to remove browser profile outside application data directory");
  await rm(profile, { recursive: true, force: true });
}

export async function withCanvasPage<T>(
  paths: AppPaths,
  baseUrl: string,
  logger: Logger | undefined,
  callback: (context: BrowserContext, page: Page) => Promise<T>
): Promise<T> {
  const origin = canvasOrigin(baseUrl);
  const context = await launchCanvasContext(paths, { headless: true, logger });
  try {
    await restoreCanvasSession(context, paths, baseUrl).catch(() => false);
    if (!(await probeAuthentication(context, baseUrl))) throw new CanvasAuthenticationError();
    const page = await context.newPage();
    // Keep same-origin browser fetch without loading dashboard scripts, SSO
    // redirects, analytics or any page that can issue a mutation.
    await context.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || !["GET", "HEAD"].includes(request.method())) return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Study Bridge</title>" });
      return url.pathname.startsWith("/api/v1/") ? route.continue() : route.abort();
    });
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => { throw new CanvasNetworkError(); });
    const result = await callback(context, page);
    await saveCanvasSession(context, paths, baseUrl);
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}
