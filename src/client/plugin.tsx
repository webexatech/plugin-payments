import { lazy, Plugin } from '@nocobase/client';
import { ACL_SNIPPET } from '../common/constants';
// The v1 client may import from the v2 client (never the other way round).
import { NAMESPACE } from '../client-v2/locale';
import { SETTINGS_KEY, setUpCheckout } from '../client-v2/checkout/setup';

const { SettingsPage } = lazy(() => import('./SettingsPage'), 'SettingsPage');

export class PluginPaymentsClient extends Plugin {
  async load() {
    const t = (key: string, options?: Record<string, unknown>) =>
      this.t(key, { ns: NAMESPACE, ...options }) as unknown as string;

    setUpCheckout(this.app.apiClient, t);

    this.app.pluginSettingsManager.add(SETTINGS_KEY, {
      title: t('Payments'),
      icon: 'CreditCardOutlined',
      Component: SettingsPage,
      aclSnippet: ACL_SNIPPET,
    });
  }
}

export default PluginPaymentsClient;
