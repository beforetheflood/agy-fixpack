export type CliLang = "en" | "zh";

function normalizeLangTag(raw: string | undefined | null): CliLang | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === "c" || v === "posix") return null;
  if (v === "zh" || v.startsWith("zh-") || v.startsWith("zh_")) return "zh";
  if (v === "en" || v.startsWith("en-") || v.startsWith("en_")) return "en";
  return null;
}

/**
 * Detects CLI display language (`"en"` | `"zh"`).
 * Priority:
 * 1. Explicit `--lang zh|en` or `--lang=zh|en` flag in `argv`
 * 2. `AGY_FIXPACK_LANG` environment variable
 * 3. POSIX `LC_ALL`, `LC_MESSAGES`, `LANG` environment variables
 * 4. OS/runtime `Intl.DateTimeFormat().resolvedOptions().locale` (works across Windows, macOS, and Linux)
 */
export function detectCliLang(
  argv: readonly string[] = process.argv,
  env: Record<string, string | undefined> = process.env,
): CliLang {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--lang" && i + 1 < argv.length) {
      const parsed = normalizeLangTag(argv[i + 1]);
      if (parsed) return parsed;
    } else if (arg.startsWith("--lang=")) {
      const parsed = normalizeLangTag(arg.slice("--lang=".length));
      if (parsed) return parsed;
    }
  }

  for (const key of ["AGY_FIXPACK_LANG", "LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const parsed = normalizeLangTag(env[key]);
    if (parsed) return parsed;
  }

  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const parsed = normalizeLangTag(locale);
    if (parsed) return parsed;
  } catch {
    // fallback to English
  }
  return "en";
}

export function tr(lang: CliLang, en: string, zh: string): string {
  return lang === "zh" ? zh : en;
}
