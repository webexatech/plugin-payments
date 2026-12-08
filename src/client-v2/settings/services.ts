import { useCallback } from 'react';
import { useT } from '../locale';

/** What the settings page needs from the host app; the v1 and v2 pages each provide it. */
export interface SettingsServices {
  request(config: {
    url: string;
    method?: 'get' | 'post';
    params?: Record<string, unknown>;
    data?: unknown;
  }): Promise<unknown>;
  /** Absolute API base, e.g. "https://crm.example.com/api", used to show the webhook URL. */
  apiBaseUrl: string;
}

/** Absolute API base for a relative or absolute axios baseURL. */
export function absoluteApiBase(baseURL: string | undefined) {
  return new URL(baseURL || '/api/', window.location.href).toString();
}

export function unwrap<T>(response: unknown): T {
  return (response as { data?: { data?: T } })?.data?.data as T;
}

export function unwrapMeta(response: unknown): { count?: number } {
  return (response as { data?: { meta?: { count?: number } } })?.data?.meta || {};
}

/** Field titles are often `{{t("Name")}}` templates; render them with the core namespace. */
export function useFieldTitle() {
  const t = useT();
  return useCallback(
    (title: unknown, fallback: string) => {
      if (typeof title !== 'string' || !title.trim()) {
        return fallback;
      }
      const match = /^\{\{\s*t\(\s*["'](.+?)["']\s*(?:,[^)]*)?\)\s*\}\}$/.exec(title.trim());
      return match ? t(match[1], { ns: 'client' }) : title;
    },
    [t],
  );
}
