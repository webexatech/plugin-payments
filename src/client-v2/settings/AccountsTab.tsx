import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Radio,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import { COLLECTION_ACCOUNTS, GatewaySummary, RESOURCE_ADMIN, RESOURCE_WEBHOOK } from '../../common/constants';
import { getClientGateway } from '../checkout/registry';
import type { GatewayAccountHints } from '../checkout/types';
import { useT } from '../locale';
import { SettingsServices, unwrap } from './services';

export interface AccountRecord {
  name: string;
  gateway?: string;
  title?: string;
  label?: string;
  mode?: 'test' | 'live';
  publicKey?: string;
  enabled?: boolean;
}

interface AccountFormValues extends AccountRecord {
  secretKey?: string;
  webhookSecret?: string;
}

/** Field labels for a gateway; gateways without browser hints get generic ones. */
export function gatewayHints(type: string | undefined, gateways: GatewaySummary[]): GatewayAccountHints {
  const hints = type ? getClientGateway(type)?.admin : undefined;
  return (
    hints || {
      title: gateways.find((gateway) => gateway.type === type)?.title || type || '',
      publicKeyLabel: 'Public key',
      secretKeyLabel: 'Secret key',
      keysHelp: '',
      webhookEvents: [],
    }
  );
}

export function useAccounts(services: SettingsServices) {
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [gateways, setGateways] = useState<GatewaySummary[]>([]);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [accountsResponse, gatewaysResponse] = await Promise.all([
        services.request({
          url: `${COLLECTION_ACCOUNTS}:list`,
          method: 'get',
          params: { paginate: false, sort: ['createdAt'] },
        }),
        services.request({ url: `${RESOURCE_ADMIN}:gateways`, method: 'get' }),
      ]);
      setAccounts(unwrap<AccountRecord[]>(accountsResponse) || []);
      setGateways(unwrap<GatewaySummary[]>(gatewaysResponse) || []);
    } finally {
      setLoading(false);
    }
  }, [services]);
  useEffect(() => {
    reload();
  }, [reload]);
  return { accounts, gateways, loading, reload };
}

export function webhookUrl(services: SettingsServices, accountName: string) {
  return `${services.apiBaseUrl.replace(/\/$/, '')}/${RESOURCE_WEBHOOK}:receive?account=${encodeURIComponent(
    accountName,
  )}`;
}

export const AccountsTab: React.FC<{
  services: SettingsServices;
  accounts: AccountRecord[];
  gateways: GatewaySummary[];
  loading: boolean;
  reload: () => Promise<void>;
}> = ({ services, accounts, gateways, loading, reload }) => {
  const t = useT();
  const { message } = App.useApp();
  const [editing, setEditing] = useState<AccountRecord | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [form] = Form.useForm<AccountFormValues>();
  const isNew = editing === 'new';
  const gatewayType = Form.useWatch('gateway', form);
  const hints = gatewayHints(gatewayType, gateways);

  useEffect(() => {
    if (editing) {
      form.resetFields();
      form.setFieldsValue(
        isNew
          ? { gateway: gateways[0]?.type, mode: 'test', enabled: true }
          : { ...editing, secretKey: '', webhookSecret: '' },
      );
    }
  }, [editing, form, isNew, gateways]);

  const save = async () => {
    const values = await form.validateFields();
    setSaving(true);
    try {
      if (isNew) {
        await services.request({ url: `${COLLECTION_ACCOUNTS}:create`, method: 'post', data: values });
      } else if (editing) {
        await services.request({
          url: `${COLLECTION_ACCOUNTS}:update`,
          method: 'post',
          params: { filterByTk: editing.name },
          data: values,
        });
      }
      message.success(t('Saved'));
      setEditing(null);
      await reload();
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async (record: AccountRecord) => {
    setTesting(record.name);
    try {
      await services.request({
        url: `${RESOURCE_ADMIN}:testConnection`,
        method: 'post',
        params: { filterByTk: record.name },
      });
      message.success(t('Connected to {{gateway}}', { gateway: gatewayHints(record.gateway, gateways).title }));
    } finally {
      setTesting(null);
    }
  };

  const remove = async (name: string) => {
    await services.request({ url: `${COLLECTION_ACCOUNTS}:destroy`, method: 'post', params: { filterByTk: name } });
    await reload();
  };

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message={t('Add one account per gateway and mode, for example Razorpay test and Stripe live.')}
        description={t(
          'Secrets may be written as {{example}} to read them from encrypted environment variables instead of storing them here.',
          { example: '{{$env.NAME}}' },
        )}
      />
      <Space>
        <Button type="primary" onClick={() => setEditing('new')} disabled={!gateways.length}>
          {t('Add account')}
        </Button>
      </Space>
      <Table<AccountRecord>
        rowKey="name"
        loading={loading}
        dataSource={accounts}
        pagination={false}
        scroll={{ x: true }}
        columns={[
          { title: t('Title'), dataIndex: 'title' },
          {
            title: t('Gateway'),
            dataIndex: 'gateway',
            render: (gateway: string) => gatewayHints(gateway, gateways).title,
          },
          {
            title: t('Mode'),
            dataIndex: 'mode',
            render: (mode: string) =>
              mode === 'live' ? <Tag color="green">{t('Live')}</Tag> : <Tag color="orange">{t('Test')}</Tag>,
          },
          { title: t('Public key'), dataIndex: 'publicKey' },
          {
            title: t('Enabled'),
            dataIndex: 'enabled',
            render: (enabled: boolean) => (enabled ? t('Yes') : t('No')),
          },
          {
            title: t('Webhook URL'),
            key: 'webhook',
            render: (_, record) => (
              <Typography.Text copyable code style={{ wordBreak: 'break-all' }}>
                {webhookUrl(services, record.name)}
              </Typography.Text>
            ),
          },
          {
            title: t('Actions'),
            key: 'actions',
            render: (_, record) => (
              <Space wrap>
                <Button size="small" onClick={() => setEditing(record)}>
                  {t('Edit')}
                </Button>
                <Button size="small" loading={testing === record.name} onClick={() => testConnection(record)}>
                  {t('Test connection')}
                </Button>
                <Popconfirm title={t('Delete this account?')} onConfirm={() => remove(record.name)}>
                  <Button size="small" danger>
                    {t('Delete')}
                  </Button>
                </Popconfirm>
              </Space>
            ),
          },
        ]}
      />
      <Drawer
        open={!!editing}
        width={560}
        title={isNew ? t('Add account') : t('Edit account')}
        onClose={() => setEditing(null)}
        destroyOnClose
        extra={
          <Space>
            <Button onClick={() => setEditing(null)}>{t('Cancel')}</Button>
            <Button type="primary" loading={saving} onClick={save}>
              {t('Save')}
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical">
          <Form.Item name="gateway" label={t('Gateway')} rules={[{ required: true }]}>
            <Select
              disabled={!isNew}
              options={gateways.map((gateway) => ({
                value: gateway.type,
                label: gatewayHints(gateway.type, gateways).title,
              }))}
            />
          </Form.Item>
          {hints.keysHelp ? (
            <Alert type="info" showIcon message={t(hints.keysHelp)} style={{ marginBottom: 16 }} />
          ) : null}
          <Form.Item name="title" label={t('Title')} rules={[{ required: true }]} extra={t('Only admins see this.')}>
            <Input />
          </Form.Item>
          <Form.Item
            name="label"
            label={t('Name shown to visitors')}
            extra={t('Shown when a form offers several payment methods. Defaults to {{name}}.', { name: hints.title })}
          >
            <Input placeholder={hints.title} />
          </Form.Item>
          <Form.Item name="mode" label={t('Mode')} extra={t('Use test keys while you set up a form.')}>
            <Radio.Group
              options={[
                { value: 'test', label: t('Test') },
                { value: 'live', label: t('Live') },
              ]}
            />
          </Form.Item>
          <Form.Item name="publicKey" label={t(hints.publicKeyLabel)} rules={[{ required: true }]}>
            <Input placeholder={hints.publicKeyPlaceholder} autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="secretKey"
            label={t(hints.secretKeyLabel)}
            rules={isNew ? [{ required: true }] : []}
            extra={isNew ? undefined : t('Leave blank to keep the current secret.')}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            name="webhookSecret"
            label={t('Webhook secret')}
            extra={
              isNew
                ? t(
                    'Recommended. Set the same secret (or copy the signing secret) from the webhook in the gateway dashboard.',
                  )
                : t('Leave blank to keep the current secret.')
            }
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="enabled" label={t('Enabled')} valuePropName="checked">
            <Switch />
          </Form.Item>
          {!isNew && editing ? (
            <Alert
              type="info"
              showIcon
              message={t('Webhook URL')}
              description={
                <Space direction="vertical">
                  <Typography.Text copyable code style={{ wordBreak: 'break-all' }}>
                    {webhookUrl(services, editing.name)}
                  </Typography.Text>
                  {hints.webhookEvents.length ? (
                    <span>
                      {t('In the gateway dashboard, add this URL as a webhook with these events: {{events}}.', {
                        events: hints.webhookEvents.join(', '),
                      })}
                    </span>
                  ) : null}
                  <span>
                    {t(
                      'Webhooks are recommended: they confirm delayed payments and refunds right away. The plugin also asks the gateway about open payments every minute.',
                    )}
                  </span>
                </Space>
              }
            />
          ) : null}
        </Form>
      </Drawer>
    </Space>
  );
};
