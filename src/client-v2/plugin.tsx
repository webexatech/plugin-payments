import type { Application } from '@nocobase/client-v2';
import { Plugin } from '@nocobase/client-v2';
import { ACL_SNIPPET } from '../common/constants';
import { setUpCheckout, SETTINGS_KEY } from './checkout/setup';
import { NAMESPACE } from './locale';

export class PluginPaymentsClientV2 extends Plugin<Record<string, never>, Application> {
  async load() {
    const t = (key: string, options?: Record<string, unknown>) =>
      this.t(key, { ns: NAMESPACE, ...options }) as unknown as string;

    setUpCheckout(this.app.apiClient, t);

    const title = t('Payments');
    this.pluginSettingsManager.addMenuItem({
      key: SETTINGS_KEY,
      title,
      icon: 'CreditCardOutlined',
      aclSnippet: ACL_SNIPPET,
    });
    this.pluginSettingsManager.addPageTabItem({
      menuKey: SETTINGS_KEY,
      key: 'index',
      title,
      componentLoader: () => import('./SettingsPage'),
    });
  }
}

export default PluginPaymentsClientV2;
