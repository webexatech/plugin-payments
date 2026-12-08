import { useApp } from '@nocobase/client-v2';
import React, { useMemo } from 'react';
import { PaymentsSettings, SettingsServices } from './settings/PaymentsSettings';
import { absoluteApiBase } from './settings/services';

/** Settings page for the v2 client: wires the shared page to the v2 application's API client. */
const SettingsPage: React.FC = () => {
  const app = useApp();
  const services = useMemo<SettingsServices>(
    () => ({
      request: (config) => app.apiClient.request(config),
      apiBaseUrl: absoluteApiBase(app.apiClient.axios.defaults.baseURL),
    }),
    [app],
  );
  return <PaymentsSettings services={services} />;
};

export default SettingsPage;
