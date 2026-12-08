import { App, Button, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import {
  COLLECTION_PAYMENTS,
  formatMinorAmount,
  GatewaySummary,
  PaymentStatus,
  PublicFormSummary,
  RESOURCE_ADMIN,
} from '../../common/constants';
import { gatewayHints } from './AccountsTab';
import { useT } from '../locale';
import { SettingsServices, unwrap, unwrapMeta } from './services';

interface PaymentEvent {
  at: string;
  type: string;
  detail?: string;
}

interface PaymentRecord {
  id: number;
  reference: string;
  formKey: string;
  gateway?: string;
  mode?: string;
  recordMode?: string;
  orderId?: string;
  paymentId?: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  method?: string;
  email?: string;
  contact?: string;
  recordId?: string;
  collectionName?: string;
  consumedAt?: string;
  error?: string;
  events?: PaymentEvent[];
  createdAt: string;
}

const STATUS_COLORS: Record<PaymentStatus, string> = {
  created: 'default',
  processing: 'blue',
  paid: 'green',
  failed: 'red',
  refunded: 'purple',
  expired: 'orange',
  cancelled: 'default',
};

const PAGE_SIZE = 20;

export const PaymentsTab: React.FC<{
  services: SettingsServices;
  forms: PublicFormSummary[];
  gateways: GatewaySummary[];
}> = ({ services, forms, gateways }) => {
  const t = useT();
  const { message } = App.useApp();
  const [rows, setRows] = useState<PaymentRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<PaymentStatus | undefined>();
  const [formKey, setFormKey] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState<number | null>(null);

  const statusLabels: Record<PaymentStatus, string> = {
    created: t('Awaiting payment'),
    processing: t('Processing'),
    paid: t('Paid'),
    failed: t('Failed'),
    refunded: t('Refunded'),
    expired: t('Expired'),
    cancelled: t('Replaced'),
  };
  const formTitle = (key: string) => forms.find((form) => form.key === key)?.title || key;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const filter: Record<string, unknown> = {};
      if (status) {
        filter.status = status;
      }
      if (formKey) {
        filter.formKey = formKey;
      }
      const response = await services.request({
        url: `${COLLECTION_PAYMENTS}:list`,
        method: 'get',
        params: { page, pageSize: PAGE_SIZE, sort: ['-createdAt'], filter: JSON.stringify(filter) },
      });
      setRows(unwrap<PaymentRecord[]>(response) || []);
      setTotal(unwrapMeta(response).count || 0);
    } finally {
      setLoading(false);
    }
  }, [services, page, status, formKey]);

  useEffect(() => {
    load();
  }, [load]);

  const sync = async (record: PaymentRecord) => {
    setSyncing(record.id);
    try {
      await services.request({
        url: `${RESOURCE_ADMIN}:syncPayment`,
        method: 'post',
        params: { filterByTk: record.id },
      });
      message.success(t('Checked with {{gateway}}', { gateway: gatewayHints(record.gateway, gateways).title }));
      await load();
    } finally {
      setSyncing(null);
    }
  };

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space wrap>
        <Select
          allowClear
          aria-label={t('Status')}
          placeholder={t('All statuses')}
          style={{ minWidth: 180 }}
          value={status}
          onChange={(value) => {
            setPage(1);
            setStatus(value);
          }}
          options={(Object.keys(statusLabels) as PaymentStatus[]).map((key) => ({
            value: key,
            label: statusLabels[key],
          }))}
        />
        <Select
          allowClear
          aria-label={t('Form')}
          placeholder={t('All forms')}
          style={{ minWidth: 220 }}
          value={formKey}
          onChange={(value) => {
            setPage(1);
            setFormKey(value);
          }}
          options={forms.map((form) => ({ value: form.key, label: form.title || form.key }))}
        />
        <Button onClick={load}>{t('Refresh')}</Button>
      </Space>
      <Table<PaymentRecord>
        rowKey="id"
        loading={loading}
        dataSource={rows}
        scroll={{ x: true }}
        pagination={{ current: page, pageSize: PAGE_SIZE, total, onChange: setPage, showSizeChanger: false }}
        expandable={{
          rowExpandable: (record) => !!record.events?.length,
          expandedRowRender: (record) => (
            <ul style={{ margin: 0, paddingInlineStart: 20 }}>
              {(record.events || []).map((event, index) => (
                <li key={`${event.at}-${index}`}>
                  <Typography.Text type="secondary">{new Date(event.at).toLocaleString()}</Typography.Text>{' '}
                  <Typography.Text code>{event.type}</Typography.Text> {event.detail}
                </li>
              ))}
            </ul>
          ),
        }}
        columns={[
          {
            title: t('Created at'),
            dataIndex: 'createdAt',
            render: (value: string) => new Date(value).toLocaleString(),
          },
          { title: t('Form'), dataIndex: 'formKey', render: formTitle },
          {
            title: t('Gateway'),
            dataIndex: 'gateway',
            render: (gateway: string) => gatewayHints(gateway, gateways).title,
          },
          {
            title: t('Amount'),
            key: 'amount',
            render: (_, record) => formatMinorAmount(Number(record.amount), record.currency),
          },
          {
            title: t('Status'),
            dataIndex: 'status',
            render: (value: PaymentStatus, record) => (
              <Space size={4}>
                <Tag color={STATUS_COLORS[value]}>{statusLabels[value] || value}</Tag>
                {record.mode !== 'live' ? <Tag color="orange">{t('Test')}</Tag> : null}
                {record.error ? (
                  <Tooltip title={record.error}>
                    <Tag color="red">{t('Problem')}</Tag>
                  </Tooltip>
                ) : null}
              </Space>
            ),
          },
          {
            title: t('Gateway order ID'),
            dataIndex: 'orderId',
            render: (value: string) => <Typography.Text copyable>{value}</Typography.Text>,
          },
          { title: t('Payment ID'), dataIndex: 'paymentId' },
          { title: t('Method'), dataIndex: 'method' },
          { title: t('Email'), dataIndex: 'email' },
          {
            title: t('Record'),
            key: 'record',
            render: (_, record) =>
              record.recordId ? `${record.collectionName} #${record.recordId}` : t('Not created yet'),
          },
          {
            title: t('Actions'),
            key: 'actions',
            render: (_, record) =>
              record.orderId && record.status !== 'refunded' ? (
                <Button size="small" loading={syncing === record.id} onClick={() => sync(record)}>
                  {t('Check with gateway')}
                </Button>
              ) : null,
          },
        ]}
      />
    </Space>
  );
};
