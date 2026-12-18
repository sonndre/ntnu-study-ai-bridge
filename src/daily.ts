import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SyncSummary } from "./types.js";

const execFileAsync = promisify(execFile);

type Change = Record<string, unknown>;

export function renderDailyChangeReport(summary: SyncSummary, changes: Change[]): string {
  const lines = [
    "# NTNU Study AI – daily change report",
    "",
    `Generated: ${summary.completedAt}`,
    `Synchronization started: ${summary.startedAt}`,
    "",
    `## Changes (${changes.length})`,
    ""
  ];
  if (changes.length === 0) lines.push("No new or changed course material was detected.");
  else for (const change of changes) lines.push(`- ${change.detectedAt ?? ""} — ${change.courseCode ?? ""}: ${change.changeType ?? "changed"} — ${change.title ?? "Untitled"}${change.url ? ` — ${change.url}` : ""}`);
  lines.push("", `## Warnings (${summary.warnings.length})`, "");
  if (summary.warnings.length === 0) lines.push("No synchronization warnings.");
  else for (const warning of summary.warnings) lines.push(`- ${warning.course ? `${warning.course}: ` : ""}${warning.source ? `${warning.source}: ` : ""}${warning.message}`);
  return `${lines.join("\n")}\n`;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export async function showWindowsChangeNotification(changes: number, warnings: number, critical = 0): Promise<boolean> {
  if (process.platform !== "win32" || (changes === 0 && warnings === 0)) return false;
  const body = changes > 0
    ? `${critical ? `${critical} urgent; ` : ""}${changes} important course change${changes === 1 ? "" : "s"}${warnings ? `; ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}.`
    : `${warnings} synchronization warning${warnings === 1 ? "" : "s"}.`;
  const toast = `<toast><visual><binding template="ToastGeneric"><text>NTNU Study AI</text><text>${xml(body)}</text></binding></visual></toast>`;
  const script = [
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml($env:NTNU_STUDY_AI_TOAST_XML)",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('NTNU Study AI').Show($toast)"
  ].join("; ");
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 5_000,
      env: { ...process.env, NTNU_STUDY_AI_TOAST_XML: toast }
    });
    return true;
  } catch {
    return false;
  }
}

export const WINDOWS_DAILY_TASK_NAME = "NTNU Study AI Portfolio - daily sync";

type TaskStatus = { supported: boolean; installed: boolean | null; task: string; checkedAt: string | null; warning?: string; checkState?: "checking" | "complete" | "unavailable" };
let taskStatus: TaskStatus = { supported: process.platform === "win32", installed: process.platform === "win32" ? null : false, task: WINDOWS_DAILY_TASK_NAME, checkedAt: null };
let taskProbe: Promise<TaskStatus> | undefined;

export function cachedWindowsDailyTaskStatus(): TaskStatus {
  return { ...taskStatus, checkState: taskStatus.checkedAt ? taskStatus.installed === null ? "unavailable" : "complete" : taskStatus.supported ? "checking" : "complete" };
}

export async function windowsDailyTaskStatus(): Promise<TaskStatus> {
  if (process.platform !== "win32") return cachedWindowsDailyTaskStatus();
  if (taskProbe) return taskProbe;
  if (taskStatus.checkedAt && Date.now() - Date.parse(taskStatus.checkedAt) < 5 * 60_000) return cachedWindowsDailyTaskStatus();
  taskProbe = (async () => {
    try {
      await execFileAsync("schtasks.exe", ["/Query", "/TN", WINDOWS_DAILY_TASK_NAME], { windowsHide: true, timeout: 2_000 });
      taskStatus = { supported: true, installed: true, task: WINDOWS_DAILY_TASK_NAME, checkedAt: new Date().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Failure/timeout is not proof that the task is absent.
      const absent = /cannot find|does not exist|finner ikke|finnes ikke/i.test(message);
      taskStatus = { supported: true, installed: absent ? false : null, task: WINDOWS_DAILY_TASK_NAME, checkedAt: new Date().toISOString(), ...(!absent ? { warning: "Task Scheduler check unavailable; this does not prevent study tools from working." } : {}) };
    }
    return cachedWindowsDailyTaskStatus();
  })().finally(() => { taskProbe = undefined; });
  return taskProbe;
}

export async function removeWindowsDailyTask(): Promise<{ removed: boolean; task: string }> {
  if (process.platform !== "win32") throw new Error("Windows Task Scheduler is only available on Windows");
  const status = await windowsDailyTaskStatus();
  if (status.installed === null) throw new Error("Cannot confirm the legacy task state. Task Scheduler may be unavailable; no task was removed.");
  if (!status.installed) return { removed: false, task: WINDOWS_DAILY_TASK_NAME };
  await execFileAsync("schtasks.exe", ["/Delete", "/F", "/TN", WINDOWS_DAILY_TASK_NAME], { windowsHide: true, timeout: 5_000 });
  taskStatus = { supported: true, installed: false, task: WINDOWS_DAILY_TASK_NAME, checkedAt: new Date().toISOString() };
  return { removed: true, task: WINDOWS_DAILY_TASK_NAME };
}

export async function installWindowsDailyTask(options: { cliPath: string; home?: string; time: string }): Promise<{ task: string; time: string; command: string }> {
  if (process.platform !== "win32") throw new Error("Automatic Task Scheduler installation is only available on Windows");
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(options.time)) throw new Error("Time must use 24-hour HH:mm format, for example 07:00");
  const task = WINDOWS_DAILY_TASK_NAME;
  const command = `"${process.execPath}" "${options.cliPath}"${options.home ? ` --home "${options.home}"` : ""} daily --notify`;
  await execFileAsync("schtasks.exe", ["/Create", "/F", "/SC", "DAILY", "/ST", options.time, "/TN", task, "/TR", command], { windowsHide: true, timeout: 5_000 });
  taskStatus = { supported: true, installed: true, task, checkedAt: new Date().toISOString() };
  return { task, time: options.time, command };
}
