import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Cookie } from "playwright-core";
import type { AppPaths } from "../paths.js";

const SESSION_FILE = "canvas-session.dpapi";
const ENTROPY = Buffer.from("NTNUStudyAI/CanvasSession/v1", "utf8").toString("base64");

const DPAPI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$operation = $env:NTNU_STUDY_AI_DPAPI_OPERATION
$entropy = [Convert]::FromBase64String($env:NTNU_STUDY_AI_DPAPI_ENTROPY)
$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
if ($operation -eq 'protect') {
  $result = [Security.Cryptography.ProtectedData]::Protect(
    $inputBytes,
    $entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
} elseif ($operation -eq 'unprotect') {
  $result = [Security.Cryptography.ProtectedData]::Unprotect(
    $inputBytes,
    $entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
} else {
  throw "Unsupported DPAPI operation"
}
[Console]::Out.Write([Convert]::ToBase64String($result))
`;

function sessionPath(paths: AppPaths): string {
  return path.join(paths.browserProfile, SESSION_FILE);
}

function runDpapi(operation: "protect" | "unprotect", input: Buffer): Promise<Buffer> {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("Durable Canvas sessions currently require Windows DPAPI"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", DPAPI_SCRIPT],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          NTNU_STUDY_AI_DPAPI_OPERATION: operation,
          NTNU_STUDY_AI_DPAPI_ENTROPY: ENTROPY,
        },
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.resume();
    child.stdin.once("error", reject);
    child.once("error", reject);
    // 'close' waits for all encrypted output to arrive, unlike 'exit'.
    child.once("close", (code) => {
      if (code !== 0 || !stdout.trim()) {
        reject(new Error("Windows session protection failed. Check Windows PowerShell and the current user profile."));
        return;
      }
      try {
        resolve(Buffer.from(stdout.trim(), "base64"));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(input.toString("base64"));
  });
}

function isCanvasCookie(cookie: Cookie, baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname.toLowerCase();
  const domain = cookie.domain.toLowerCase().replace(/^\./, "");
  return domain === host || host.endsWith(`.${domain}`);
}

function isStoredCookie(value: unknown): value is Cookie {
  if (!value || typeof value !== "object") return false;
  const cookie = value as Partial<Cookie>;
  return typeof cookie.name === "string"
    && typeof cookie.value === "string"
    && typeof cookie.domain === "string"
    && typeof cookie.path === "string"
    && typeof cookie.expires === "number"
    && typeof cookie.httpOnly === "boolean"
    && typeof cookie.secure === "boolean"
    && ["Strict", "Lax", "None"].includes(String(cookie.sameSite));
}

export async function saveCanvasSession(context: BrowserContext, paths: AppPaths, baseUrl: string): Promise<void> {
  const cookies = (await context.cookies([baseUrl])).filter((cookie) => isCanvasCookie(cookie, baseUrl));
  if (cookies.length === 0) throw new Error("Canvas authenticated, but no Canvas session cookies were available to retain");
  const plaintext = Buffer.from(JSON.stringify({ version: 1, cookies }), "utf8");
  const encrypted = await runDpapi("protect", plaintext);
  await mkdir(paths.browserProfile, { recursive: true });
  const target = sessionPath(paths);
  const temporary = target + "." + crypto.randomUUID();
  try {
    await writeFile(temporary, encrypted, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function restoreCanvasSession(context: BrowserContext, paths: AppPaths, baseUrl: string): Promise<boolean> {
  let encrypted: Buffer;
  try {
    encrypted = await readFile(sessionPath(paths));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const plaintext = await runDpapi("unprotect", encrypted);
  const parsed = JSON.parse(plaintext.toString("utf8")) as { version?: unknown; cookies?: unknown };
  if (parsed.version !== 1 || !Array.isArray(parsed.cookies)) throw new Error("Invalid encrypted Canvas session format");
  const cookies = parsed.cookies.filter(isStoredCookie).filter((cookie) => isCanvasCookie(cookie, baseUrl));
  if (cookies.length === 0) throw new Error("Encrypted Canvas session contains no valid Canvas cookies");
  await context.addCookies(cookies);
  return true;
}
