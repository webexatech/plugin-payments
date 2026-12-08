import { useAPIClient } from '@nocobase/client';
import React, { useMemo } from 'react';
// The v1 client may import from the v2 client (never the other way round).
import { PaymentsSettings, SettingsServices } from '../client-v2/settings/PaymentsSettings';
import { absoluteApiBase } from '../client-v2/settings/services';

/** Settings page for the v1 client (`/admin`): wires the shared page to the v1 API client. */
export const SettingsPage: React.FC = () => {
  const api = useAPIClient();
  const services = useMemo<SettingsServices>(
    () => ({
      request: (config) => api.request(config),
      apiBaseUrl: absoluteApiBase(api.axios.defaults.baseURL),
    }),
    [api],
  );
  return <PaymentsSettings services={services} />;
};
