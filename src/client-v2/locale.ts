import type { TOptions } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { PLUGIN_PACKAGE } from '../common/constants';

export const NAMESPACE: string = PLUGIN_PACKAGE;

/**
 * Translation hook for this plugin. React already escapes rendered text, so i18next's own HTML escaping is turned off;
 * otherwise interpolated values such as amounts with "/" would be escaped twice.
 */
export function useT() {
  const { t } = useTranslation([NAMESPACE, 'client'], { nsMode: 'fallback' });
  return useCallback(
    (key: string, options?: TOptions) =>
      t(key, { ...options, interpolation: { escapeValue: false, ...options?.interpolation } }) as string,
    [t],
  );
}
