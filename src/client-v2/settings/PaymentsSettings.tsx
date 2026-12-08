import { App, Card, Tabs } from 'antd';
import React from 'react';
import { useT } from '../locale';
import { AccountsTab, useAccounts } from './AccountsTab';
import { FormsTab, usePublicForms } from './FormsTab';
import { PaymentsTab } from './PaymentsTab';
import type { SettingsServices } from './services';

export type { SettingsServices } from './services';

/** The plugin's settings page. Runtime-agnostic: the v1 and v2 clients pass their own `services`. */
export const PaymentsSettings: React.FC<{ services: SettingsServices }> = ({ services }) => {
  const t = useT();
  const accounts = useAccounts(services);
  const forms = usePublicForms(services);

  return (
    <App>
      <Card variant="borderless">
        <Tabs
          items={[
            {
              key: 'forms',
              label: t('Forms'),
              children: (
                <FormsTab
                  services={services}
                  accounts={accounts.accounts}
                  gateways={accounts.gateways}
                  forms={forms.forms}
                  loading={forms.loading}
                  reload={forms.reload}
                />
              ),
            },
            {
              key: 'payments',
              label: t('Payments'),
              children: <PaymentsTab services={services} forms={forms.forms} gateways={accounts.gateways} />,
            },
            {
              key: 'accounts',
              label: t('Accounts'),
              children: (
                <AccountsTab
                  services={services}
                  accounts={accounts.accounts}
                  gateways={accounts.gateways}
                  loading={accounts.loading}
                  reload={accounts.reload}
                />
              ),
            },
          ]}
        />
      </Card>
    </App>
  );
};
