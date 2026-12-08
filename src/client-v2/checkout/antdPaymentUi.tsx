import { Button, message, Modal, Space, Typography } from 'antd';
import React from 'react';
import type { PaymentUi } from './types';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Dialogs and toasts for the payment flow. The interceptor runs outside React, so it uses antd's static API, which
 * works on both the v1 and the v2 public form pages.
 */
export function createAntdPaymentUi(t: Translate): PaymentUi {
  return {
    t: (key, options) => t(key, { ...options, interpolation: { escapeValue: false } }),

    confirm: ({ title, content, okText, cancelText }) =>
      new Promise<boolean>((resolve) => {
        Modal.confirm({
          title,
          content,
          okText,
          cancelText,
          autoFocusButton: 'ok',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      }),

    choose: ({ title, content, choices, cancelText }) =>
      new Promise<string | null>((resolve) => {
        let settled = false;
        const settle = (value: string | null) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        const dialog = Modal.confirm({
          title,
          icon: null,
          cancelText,
          content: (
            <Space direction="vertical" size="middle" style={{ width: '100%' }}>
              <Typography.Text>{content}</Typography.Text>
              <Space direction="vertical" style={{ width: '100%' }} role="group" aria-label={title}>
                {choices.map((choice, index) => (
                  <Button
                    key={choice.value}
                    block
                    size="large"
                    type={index === 0 ? 'primary' : 'default'}
                    autoFocus={index === 0}
                    onClick={() => {
                      settle(choice.value);
                      dialog.destroy();
                    }}
                  >
                    {choice.label}
                    {choice.hint ? (
                      <Typography.Text type="secondary" style={{ marginInlineStart: 8, fontSize: 12 }}>
                        {choice.hint}
                      </Typography.Text>
                    ) : null}
                  </Button>
                ))}
              </Space>
            </Space>
          ),
          footer: (_, { CancelBtn }) => <CancelBtn />,
          onCancel: () => settle(null),
        });
      }),

    openPanel: ({ title, onCancel }) =>
      new Promise((resolve) => {
        let closedByCode = false;
        const dialog = Modal.info({
          title,
          icon: null,
          width: 560,
          closable: true,
          maskClosable: false,
          footer: null,
          content: (
            <div
              style={{ minHeight: 420 }}
              ref={(element) => {
                if (element) {
                  resolve({
                    element,
                    close: () => {
                      closedByCode = true;
                      dialog.destroy();
                    },
                  });
                }
              }}
            />
          ),
          afterClose: () => {
            if (!closedByCode) {
              onCancel();
            }
          },
        });
      }),

    notify: (type, content) => {
      message.open({ type, content, duration: type === 'error' || type === 'warning' ? 6 : 3 });
    },
  };
}
