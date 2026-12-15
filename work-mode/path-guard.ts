/**
 * path-guard.ts — 硬保护/提醒路径检测 & Glob 匹配工具
 */

import { resolve, isAbsolute } from "node:path";
import {
  ADVISORY_PATH_PATTERNS,
  PROTECTED_PATH_PATTERNS,
} from "./types.js";

export function isProtectedPath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/");
  return PROTECTED_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function isAdvisoryPath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/");
  return ADVISORY_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function wildcardMatch(pattern: string, target: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\x00/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(target.trim());
}

export function isUnder(base: string, target: string): boolean {
  const b = (base.endsWith("/") ? base : base + "/").replace(/\\/g, "/");
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(target);
  const t = (isAbsolute(target) || isWindowsAbsolute ? target : resolve(base, target)).replace(/\\/g, "/");
  return t.toLowerCase().startsWith(b.toLowerCase());
}

export function resolvePath(base: string, p: string): string {
  const clean = p.replace(/^@/, "");
  // node:path on a POSIX host does not recognize Windows drive paths, but
  // cmd/powershell inputs can still carry them while the extension is tested
  // or hosted cross-platform.
  return isAbsolute(clean) || /^[a-zA-Z]:[\\/]/.test(clean)
    ? clean
    : resolve(base, clean);
}

export function guessPathPattern(raw: string): string {
  const sep = raw.includes("\\") && !raw.includes("/") ? "\\" : "/";
  const parts = raw.split(/[\\/]/);
  if (parts.length <= 2) return `${raw}${sep}*`;
  return `${parts.slice(0, -1).join(sep)}${sep}*`;
}

export function guessCmdPattern(raw: string): string {
  return raw
    .replace(/"[^"]*"/g, "*")
    .replace(/'[^']*'/g, "*")
    .replace(/\S+/g, (w) =>
      /^[a-zA-Z0-9_./:-]+$/.test(w) ? w : "*",
    );
}
