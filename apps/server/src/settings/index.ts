import { all, run, tx } from '../db/index.js';
import {
  DEFAULT_ABOUT_PAGE,
  DEFAULT_SITE_DESCRIPTION,
  defaultSettings,
  LEGACY_DEFAULT_ABOUT_PAGE,
  LEGACY_DEFAULT_SITE_DESCRIPTION,
  parseSetting,
  PUBLIC_SETTING_KEYS,
  SETTING_MAP,
  serializeSetting,
  type SettingField,
} from './registry.js';

let cache: Map<string, string> | null = null;

function load(): Map<string, string> {
  if (cache) return cache;
  // 缓存未预热时先用默认值，预热在启动阶段异步完成
  cache = new Map<string, string>(Object.entries(defaultSettings()));
  return cache;
}

/** 启动时把设置表读进内存缓存（之后 str/num/bool 都是同步读取） */
export async function warmSettings(): Promise<void> {
  const rows = await all<{ key: string; value: string }>('SELECT key, value FROM settings');
  const map = new Map<string, string>(Object.entries(defaultSettings()));
  for (const row of rows) map.set(row.key, row.value);
  cache = map;
}

export function invalidateSettings(): void {
  cache = null;
}

export function rawSetting(key: string): string | undefined {
  return load().get(key);
}

export function typedSetting<T = unknown>(key: string): T {
  const field = SETTING_MAP[key];
  if (!field) return load().get(key) as unknown as T;
  return parseSetting(load().get(key), field) as T;
}

export function str(key: string, fallback = ''): string {
  const value = rawSetting(key);
  return value === undefined || value === '' ? fallback : value;
}

export function num(key: string, fallback = 0): number {
  const value = Number(rawSetting(key));
  return Number.isFinite(value) ? value : fallback;
}

export function bool(key: string, fallback = false): boolean {
  const value = rawSetting(key);
  if (value === undefined) return fallback;
  return value === 'true' || value === '1';
}

export function json<T = any>(key: string, fallback: T): T {
  const value = rawSetting(key);
  if (value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** All settings, values already coerced to their declared type. */
export function allSettings(options: { maskSecrets?: boolean } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(SETTING_MAP)) {
    if (options.maskSecrets && field.secret && rawSetting(key)) {
      out[key] = '********';
      continue;
    }
    out[key] = typedSetting(key);
  }
  return out;
}

/** Subset of settings that is safe (and useful) to ship to the browser. */
export function publicSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_SETTING_KEYS) {
    const field = SETTING_MAP[key];
    if (!field || field.secret) continue;
    out[key] = typedSetting(key);
  }

  // Legal/about copy and site metadata may contain site-name placeholders. Keep
  // custom copy intact, but transparently migrate the old built-in defaults so
  // renaming a site never leaves stale branding in the public UI.
  if (out.site_description === LEGACY_DEFAULT_SITE_DESCRIPTION) out.site_description = DEFAULT_SITE_DESCRIPTION;
  if (out.about_page === LEGACY_DEFAULT_ABOUT_PAGE) out.about_page = DEFAULT_ABOUT_PAGE;

  const siteName = String(out.site_name ?? 'OGOJ').trim() || 'OGOJ';
  if (siteName !== 'OGOJ') {
    const keywords = String(out.site_keywords ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item && item !== 'Oganesson' && item !== 'OGOJ');
    out.site_keywords = [...new Set([siteName, ...keywords])].join(',');
  }
  const hasCustomFullName = Boolean(rawSetting('site_full_name'));
  let siteFullName = String(out.site_full_name ?? '').trim();
  // Existing installs only stored site_name when it was renamed. In that case
  // the built-in project full name must not leak into a differently named site.
  if (!hasCustomFullName && siteName !== 'OGOJ') siteFullName = siteName;
  siteFullName = siteFullName.replaceAll('{site_name}', siteName);
  out.site_full_name = siteFullName;

  const replaceTokens = (value: string) =>
    value.replaceAll('{site_name}', siteName).replaceAll('{site_full_name}', siteFullName);
  for (const [key, value] of Object.entries(out)) {
    if (key !== 'site_name' && typeof value === 'string') out[key] = replaceTokens(value);
  }
  return out;
}

export interface SettingChange {
  key: string;
  value: unknown;
  oldValue?: unknown;
}

/** Validate + persist a batch of settings, returning the applied changes. */
export async function updateSettings(patch: Record<string, unknown>): Promise<SettingChange[]> {
  const changes: SettingChange[] = [];
  await tx(async () => {
    for (const [key, rawValue] of Object.entries(patch)) {
      const field: SettingField | undefined = SETTING_MAP[key];
      if (!field) continue;
      // A masked secret placeholder means "keep the stored value".
      if (field.secret && rawValue === '********') continue;
      const serialized = validate(field, rawValue);
      const oldValue = typedSetting(key);
      await run(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        [key, serialized],
      );
      if (oldValue !== rawValue) changes.push({ key, value: rawValue, oldValue });
    }
  });
  await warmSettings();
  return changes;
}

export function validate(field: SettingField, value: unknown): string {
  switch (field.type) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      let num = Number(value);
      if (!Number.isFinite(num)) num = Number(field.default);
      if (field.min !== undefined) num = Math.max(field.min, num);
      if (field.max !== undefined) num = Math.min(field.max, num);
      return String(num);
    }
    case 'json': {
      if (typeof value === 'string') {
        try {
          JSON.parse(value);
          return value;
        } catch {
          return serializeSetting(field.default, field.type);
        }
      }
      return JSON.stringify(value ?? []);
    }
    default: {
      let text = String(value ?? '');
      if (typeof field.max === 'number') text = text.slice(0, Math.max(64, field.max));
      return text;
    }
  }
}

export async function resetSettings(keys?: string[]): Promise<void> {
  if (keys?.length) {
    await tx(async () => {
      for (const key of keys) await run('DELETE FROM settings WHERE key = ?', [key]);
    });
  } else {
    await run('DELETE FROM settings');
  }
  await warmSettings();
}

export { SETTING_GROUPS, SETTINGS, SETTING_MAP } from './registry.js';
