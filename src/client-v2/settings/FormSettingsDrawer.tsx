import {
  Alert,
  App,
  Button,
  ColorPicker,
  Divider,
  Drawer,
  Form,
  Input,
  InputNumber,
  Radio,
  Select,
  Space,
  Spin,
  Switch,
} from 'antd';
import React, { useEffect, useMemo, useState } from 'react';
import {
  COLLECTION_FORM_SETTINGS,
  FormFieldInfo,
  GatewaySummary,
  PublicFormSummary,
  RESOURCE_ADMIN,
} from '../../common/constants';
import { useT } from '../locale';
import { AccountRecord, gatewayHints } from './AccountsTab';
import { SettingsServices, unwrap, useFieldTitle } from './services';

const NUMBER_TYPES = ['integer', 'bigInt', 'float', 'double', 'decimal', 'real', 'number'];
const TEXT_TYPES = ['string', 'text', 'uid', 'uuid', 'nanoid'];
const LINK_TYPES = ['belongsTo', 'belongsToMany', 'belongsToArray'];
const CURRENCIES = [
  'INR',
  'USD',
  'EUR',
  'GBP',
  'AED',
  'SGD',
  'AUD',
  'CAD',
  'NZD',
  'CHF',
  'JPY',
  'HKD',
  'MYR',
  'SAR',
  'QAR',
  'NPR',
  'LKR',
  'ZAR',
];

interface FormSettingsValues {
  formKey: string;
  enabled?: boolean;
  accountNames?: string[];
  currency?: string;
  recordMode?: 'afterPayment' | 'pendingFirst';
  amountMode?: 'fixed' | 'field' | 'association' | 'expression';
  fixedAmount?: number;
  amountField?: string;
  assocField?: string;
  priceField?: string;
  quantityField?: string;
  expression?: string;
  amountUnit?: 'major' | 'minor';
  rounding?: 'round' | 'ceil' | 'floor';
  minAmount?: number;
  maxAmount?: number;
  companyName?: string;
  description?: string;
  logoUrl?: string;
  themeColor?: string;
  prefillNameField?: string;
  prefillEmailField?: string;
  prefillContactField?: string;
  notesFields?: string[];
  statusField?: string;
  statusValues?: { pending?: string; paid?: string; failed?: string; refunded?: string };
  gatewayField?: string;
  orderIdField?: string;
  paymentIdField?: string;
  amountPaidField?: string;
  confirmBeforePay?: boolean;
  retryAllowed?: boolean;
  autoCapture?: boolean;
  orderExpiryMinutes?: number;
  createIfAbandoned?: boolean;
  abandonedAfterMinutes?: number;
}

const DEFAULTS: Omit<FormSettingsValues, 'formKey'> = {
  enabled: true,
  currency: 'INR',
  recordMode: 'afterPayment',
  amountMode: 'fixed',
  amountUnit: 'major',
  rounding: 'round',
  notesFields: [],
  statusValues: { pending: 'pending', paid: 'paid', failed: 'failed', refunded: 'refunded' },
  confirmBeforePay: true,
  retryAllowed: true,
  autoCapture: true,
  orderExpiryMinutes: 30,
  createIfAbandoned: true,
  abandonedAfterMinutes: 15,
};

const NULLABLE_SELECTS: Array<keyof FormSettingsValues> = [
  'amountField',
  'assocField',
  'priceField',
  'quantityField',
  'prefillNameField',
  'prefillEmailField',
  'prefillContactField',
  'statusField',
  'gatewayField',
  'orderIdField',
  'paymentIdField',
  'amountPaidField',
];

function colorToHex(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  const color = value as { toHexString?: () => string };
  return color.toHexString?.();
}

export const FormSettingsDrawer: React.FC<{
  services: SettingsServices;
  form: PublicFormSummary | null;
  accounts: AccountRecord[];
  gateways: GatewaySummary[];
  onClose: () => void;
  onSaved: () => void;
}> = ({ services, form: publicForm, accounts, gateways, onClose, onSaved }) => {
  const t = useT();
  const fieldTitle = useFieldTitle();
  const { message } = App.useApp();
  const [form] = Form.useForm<FormSettingsValues>();
  const [fields, setFields] = useState<FormFieldInfo[]>([]);
  const [exists, setExists] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const amountMode = Form.useWatch('amountMode', form);
  const recordMode = Form.useWatch('recordMode', form);
  const assocField = Form.useWatch('assocField', form);
  const enabled = Form.useWatch('enabled', form);

  useEffect(() => {
    if (!publicForm) {
      return;
    }
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const [fieldsResponse, settingsResponse] = await Promise.all([
          services.request({ url: `${RESOURCE_ADMIN}:formFields`, method: 'get', params: { formKey: publicForm.key } }),
          services.request({
            url: `${COLLECTION_FORM_SETTINGS}:get`,
            method: 'get',
            params: { filterByTk: publicForm.key },
          }),
        ]);
        if (cancelled) {
          return;
        }
        const settings = unwrap<FormSettingsValues | null>(settingsResponse);
        setFields(unwrap<{ fields: FormFieldInfo[] }>(fieldsResponse)?.fields || []);
        setExists(!!settings);
        form.resetFields();
        form.setFieldsValue({
          ...DEFAULTS,
          accountNames: accounts
            .filter((account) => account.enabled)
            .slice(0, 1)
            .map((account) => account.name),
          ...(settings || {}),
          formKey: publicForm.key,
          statusValues: { ...DEFAULTS.statusValues, ...(settings?.statusValues || {}) },
        });
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [publicForm, services, form, accounts]);

  const toOptions = (list: FormFieldInfo[], predicate: (field: FormFieldInfo) => boolean) =>
    list.filter(predicate).map((field) => ({
      value: field.name,
      label: `${fieldTitle(field.title, field.name)} (${field.name})`,
    }));

  const options = useMemo(() => {
    const isNumber = (field: FormFieldInfo) => NUMBER_TYPES.includes(field.type);
    const isText = (field: FormFieldInfo) => TEXT_TYPES.includes(field.type);
    const linked = fields.find((field) => field.name === assocField);
    return {
      number: toOptions(fields, isNumber),
      text: toOptions(fields, isText),
      scalar: toOptions(fields, (field) => isText(field) || isNumber(field) || field.type === 'boolean'),
      link: toOptions(fields, (field) => LINK_TYPES.includes(field.type)),
      price: toOptions(linked?.targetFields || [], isNumber),
    };
    // toOptions only depends on fieldTitle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields, assocField, fieldTitle]);

  const save = async () => {
    const values = await form.validateFields();
    const data: Record<string, unknown> = { ...values, themeColor: colorToHex(values.themeColor) || null };
    for (const key of NULLABLE_SELECTS) {
      if (data[key] === undefined) {
        data[key] = null;
      }
    }
    setSaving(true);
    try {
      if (exists) {
        await services.request({
          url: `${COLLECTION_FORM_SETTINGS}:update`,
          method: 'post',
          params: { filterByTk: publicForm.key },
          data,
        });
      } else {
        await services.request({ url: `${COLLECTION_FORM_SETTINGS}:create`, method: 'post', data });
      }
      message.success(t('Saved'));
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const select = (choices: Array<{ value: string; label: string }>, placeholder?: string) => (
    <Select allowClear showSearch optionFilterProp="label" options={choices} placeholder={placeholder} />
  );

  return (
    <Drawer
      open={!!publicForm}
      width={640}
      title={t('Payment settings: {{title}}', { title: publicForm?.title || publicForm?.key || '' })}
      onClose={onClose}
      destroyOnClose
      extra={
        <Space>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button type="primary" loading={saving} disabled={loading} onClick={save}>
            {t('Save')}
          </Button>
        </Space>
      }
    >
      <Spin spinning={loading}>
        <Form form={form} layout="vertical" preserve>
          <Form.Item name="formKey" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="enabled" label={t('Require payment on this form')} valuePropName="checked">
            <Switch />
          </Form.Item>
          {!accounts.length ? (
            <Alert
              type="warning"
              showIcon
              message={t('Add a payment account on the Accounts tab first.')}
              style={{ marginBottom: 16 }}
            />
          ) : null}
          <Form.Item
            name="accountNames"
            label={t('Payment methods offered')}
            rules={[{ required: !!enabled, type: 'array', min: enabled ? 1 : 0 }]}
            extra={t(
              'With several, visitors choose one after clicking Submit, in the order chosen here. Use the same currency on all of them.',
            )}
          >
            <Select
              mode="multiple"
              options={accounts.map((account) => ({
                value: account.name,
                label: `${account.title || account.name} · ${gatewayHints(account.gateway, gateways).title} (${
                  account.mode === 'live' ? t('Live') : t('Test')
                })`,
                disabled: !account.enabled,
              }))}
            />
          </Form.Item>
          <Form.Item name="currency" label={t('Currency')} rules={[{ required: true }]}>
            <Select showSearch options={CURRENCIES.map((code) => ({ value: code, label: code }))} />
          </Form.Item>
          <Form.Item name="recordMode" label={t('When is the record created?')}>
            <Radio.Group>
              <Space direction="vertical">
                <Radio value="afterPayment">
                  {t('After payment: the record is created only once the payment succeeds')}
                </Radio>
                <Radio value="pendingFirst">
                  {t(
                    'Pending first: the record is created as pending, then updated when the payment succeeds or fails',
                  )}
                </Radio>
              </Space>
            </Radio.Group>
          </Form.Item>

          <Divider orientation="left">{t('Amount')}</Divider>
          <Form.Item name="amountMode" label={t('Amount comes from')}>
            <Radio.Group
              optionType="button"
              options={[
                { value: 'fixed', label: t('Fixed amount') },
                { value: 'field', label: t('Number field') },
                { value: 'association', label: t('Linked record') },
                { value: 'expression', label: t('Expression') },
              ]}
            />
          </Form.Item>
          {amountMode === 'fixed' ? (
            <Form.Item name="fixedAmount" label={t('Amount')} rules={[{ required: true }]}>
              <InputNumber min={0} style={{ width: '100%' }} />
            </Form.Item>
          ) : null}
          {amountMode === 'field' ? (
            <Form.Item
              name="amountField"
              label={t('Number field')}
              rules={[{ required: true }]}
              extra={t('For example a donation amount the visitor types, or a calculated field.')}
            >
              {select(options.number)}
            </Form.Item>
          ) : null}
          {amountMode === 'association' || amountMode === 'expression' ? (
            <Form.Item
              name="assocField"
              label={t('Linked record field')}
              rules={[{ required: amountMode === 'association' }]}
              extra={
                amountMode === 'expression'
                  ? t('Optional. Loads the chosen record from the database so the expression can use its fields.')
                  : t('Prices are always read from the database, never from the browser.')
              }
            >
              {select(options.link)}
            </Form.Item>
          ) : null}
          {amountMode === 'association' ? (
            <>
              <Form.Item name="priceField" label={t('Price field of the linked record')} rules={[{ required: true }]}>
                {select(options.price, assocField ? undefined : t('Choose a linked record field first'))}
              </Form.Item>
              <Form.Item
                name="quantityField"
                label={t('Quantity field')}
                extra={t('Optional. The price is multiplied by this field. Several selected records are added up.')}
              >
                {select(options.number)}
              </Form.Item>
            </>
          ) : null}
          {amountMode === 'expression' ? (
            <Form.Item
              name="expression"
              label={t('Expression')}
              rules={[{ required: true }]}
              extra={t('Math.js expression. Use {{example}} for form fields and linked record fields.', {
                example: '{{seats}} * {{plan.price}} + 99',
              })}
            >
              <Input.TextArea rows={3} placeholder="{{seats}} * {{plan.price}}" />
            </Form.Item>
          ) : null}
          <Form.Item name="amountUnit" label={t('Unit of the amount')}>
            <Radio.Group
              options={[
                { value: 'major', label: t('Main unit (e.g. rupees)') },
                { value: 'minor', label: t('Smallest unit (e.g. paise)') },
              ]}
            />
          </Form.Item>
          <Form.Item name="rounding" label={t('Rounding')}>
            <Select
              options={[
                { value: 'round', label: t('Round to nearest') },
                { value: 'ceil', label: t('Round up') },
                { value: 'floor', label: t('Round down') },
              ]}
            />
          </Form.Item>
          <Space size="large" wrap>
            <Form.Item name="minAmount" label={t('Minimum amount')}>
              <InputNumber min={0} />
            </Form.Item>
            <Form.Item name="maxAmount" label={t('Maximum amount')}>
              <InputNumber min={0} />
            </Form.Item>
          </Space>

          <Divider orientation="left">{t('Checkout')}</Divider>
          <Form.Item name="companyName" label={t('Business name shown at checkout')}>
            <Input />
          </Form.Item>
          <Form.Item
            name="description"
            label={t('Description')}
            extra={t('Use {{example}} to include form values.', { example: '{{name}}' })}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="logoUrl"
            label={t('Logo URL')}
            rules={[{ type: 'url' }]}
            extra={t('Used by Razorpay. Stripe uses the branding set in the Stripe Dashboard.')}
          >
            <Input placeholder="https://" />
          </Form.Item>
          <Form.Item
            name="themeColor"
            label={t('Theme colour')}
            extra={t('Used by Razorpay. Stripe uses the branding set in the Stripe Dashboard.')}
          >
            <ColorPicker allowClear format="hex" />
          </Form.Item>
          <Form.Item name="prefillNameField" label={t('Prefill name from')}>
            {select(options.text)}
          </Form.Item>
          <Form.Item name="prefillEmailField" label={t('Prefill email from')}>
            {select(options.text)}
          </Form.Item>
          <Form.Item name="prefillContactField" label={t('Prefill phone from')}>
            {select(options.text)}
          </Form.Item>
          <Form.Item
            name="notesFields"
            label={t('Send these fields to the gateway')}
            extra={t(
              "Shown on the payment in the gateway's dashboard (Razorpay notes, Stripe metadata). Up to 13 fields.",
            )}
          >
            <Select
              mode="multiple"
              maxCount={13}
              allowClear
              showSearch
              optionFilterProp="label"
              options={options.scalar}
            />
          </Form.Item>

          <Divider orientation="left">{t('Save payment details on the record')}</Divider>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message={t('All optional. Create these fields in the form collection first, then pick them here.')}
          />
          <Form.Item name="statusField" label={t('Payment status field')}>
            {select(options.text)}
          </Form.Item>
          <Space size="small" wrap>
            <Form.Item name={['statusValues', 'pending']} label={t('Pending value')}>
              <Input />
            </Form.Item>
            <Form.Item name={['statusValues', 'paid']} label={t('Paid value')}>
              <Input />
            </Form.Item>
            <Form.Item name={['statusValues', 'failed']} label={t('Failed value')}>
              <Input />
            </Form.Item>
            <Form.Item name={['statusValues', 'refunded']} label={t('Refunded value')}>
              <Input />
            </Form.Item>
          </Space>
          <Form.Item
            name="gatewayField"
            label={t('Payment method field')}
            extra={t('Receives the gateway name, e.g. Stripe.')}
          >
            {select(options.text)}
          </Form.Item>
          <Form.Item
            name="orderIdField"
            label={t('Gateway order ID field')}
            extra={t('Razorpay order ID or Stripe Checkout Session ID.')}
          >
            {select(options.text)}
          </Form.Item>
          <Form.Item
            name="paymentIdField"
            label={t('Payment ID field')}
            extra={t('Razorpay payment ID or Stripe PaymentIntent ID.')}
          >
            {select(options.text)}
          </Form.Item>
          <Form.Item name="amountPaidField" label={t('Amount paid field')}>
            {select(options.number)}
          </Form.Item>

          <Divider orientation="left">{t('Behaviour')}</Divider>
          <Form.Item
            name="confirmBeforePay"
            label={t('Show the amount and ask before opening the payment window')}
            extra={t('Always shown when visitors choose between several payment methods.')}
            valuePropName="checked"
          >
            <Switch />
          </Form.Item>
          {recordMode === 'pendingFirst' ? (
            <Form.Item
              name="retryAllowed"
              label={t('Offer to retry when the visitor closes the payment window without paying')}
              valuePropName="checked"
            >
              <Switch />
            </Form.Item>
          ) : null}
          <Form.Item
            name="autoCapture"
            label={t('Capture authorized payments automatically')}
            valuePropName="checked"
            extra={t("Turn off only if you capture payments yourself in the gateway's dashboard.")}
          >
            <Switch />
          </Form.Item>
          <Form.Item
            name="orderExpiryMinutes"
            label={t('Mark unpaid payments as expired after (minutes)')}
            extra={[
              recordMode === 'pendingFirst' ? t('The pending record then gets the failed value.') : '',
              t('Stripe keeps a payment open for at least 30 minutes.'),
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <InputNumber min={5} />
          </Form.Item>
          {recordMode !== 'pendingFirst' ? (
            <>
              <Form.Item
                name="createIfAbandoned"
                label={t('Create the record anyway if the visitor paid but closed the page')}
                valuePropName="checked"
              >
                <Switch />
              </Form.Item>
              <Form.Item name="abandonedAfterMinutes" label={t('Wait this long before creating it (minutes)')}>
                <InputNumber min={5} />
              </Form.Item>
            </>
          ) : null}
        </Form>
      </Spin>
    </Drawer>
  );
};
