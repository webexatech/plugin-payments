import { Button, Empty, Table, Tag } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import { GatewaySummary, PublicFormSummary, RESOURCE_ADMIN } from '../../common/constants';
import { useT } from '../locale';
import type { AccountRecord } from './AccountsTab';
import { FormSettingsDrawer } from './FormSettingsDrawer';
import { SettingsServices, unwrap } from './services';

export function usePublicForms(services: SettingsServices) {
  const [forms, setForms] = useState<PublicFormSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setForms(
        unwrap<PublicFormSummary[]>(await services.request({ url: `${RESOURCE_ADMIN}:forms`, method: 'get' })) || [],
      );
    } finally {
      setLoading(false);
    }
  }, [services]);
  useEffect(() => {
    reload();
  }, [reload]);
  return { forms, loading, reload };
}

export const FormsTab: React.FC<{
  services: SettingsServices;
  accounts: AccountRecord[];
  gateways: GatewaySummary[];
  forms: PublicFormSummary[];
  loading: boolean;
  reload: () => Promise<void>;
}> = ({ services, accounts, gateways, forms, loading, reload }) => {
  const t = useT();
  const [editing, setEditing] = useState<PublicFormSummary | null>(null);

  return (
    <>
      <Table<PublicFormSummary>
        rowKey="key"
        loading={loading}
        dataSource={forms}
        pagination={false}
        locale={{ emptyText: <Empty description={t('No public forms yet. Create one under Public forms.')} /> }}
        columns={[
          { title: t('Form'), dataIndex: 'title', render: (title: string, record) => title || record.key },
          { title: t('Collection'), dataIndex: 'collection' },
          { title: t('Runtime'), dataIndex: 'version', render: (version: string) => <Tag>{version}</Tag> },
          {
            title: t('Form status'),
            dataIndex: 'formEnabled',
            render: (enabled: boolean) => (enabled ? <Tag color="blue">{t('Published')}</Tag> : <Tag>{t('Off')}</Tag>),
          },
          {
            title: t('Payment'),
            dataIndex: 'paymentEnabled',
            render: (enabled: boolean) =>
              enabled ? <Tag color="green">{t('Required')}</Tag> : <Tag>{t('Not required')}</Tag>,
          },
          {
            title: t('Actions'),
            key: 'actions',
            render: (_, record) => (
              <Button size="small" onClick={() => setEditing(record)}>
                {t('Configure')}
              </Button>
            ),
          },
        ]}
      />
      <FormSettingsDrawer
        services={services}
        form={editing}
        accounts={accounts}
        gateways={gateways}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          reload();
        }}
      />
    </>
  );
};
