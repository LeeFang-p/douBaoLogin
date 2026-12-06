import React, { useState } from 'react';
import { App as AntApp, Button, Form, Input, Typography } from 'antd';
import { LockOutlined, LoginOutlined, SafetyCertificateOutlined, UserOutlined } from '@ant-design/icons';

const { Title, Text } = Typography;

export default function LoginPage({ onSuccess }) {
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(false);

  const onFinish = async (values) => {
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: String(values.username || '').trim(),
          password: String(values.password || ''),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '登录失败');
      }
      message.success(`欢迎回来，${data.user?.displayName || data.user?.username}`);
      onSuccess(data.user);
    } catch (e) {
      message.error(e.message || '账号或密码错误');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'radial-gradient(circle at 20% 20%, #eef2ff 0%, #f8fafc 45%, #f1f5f9 100%)',
        padding: 20,
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 400,
          background: '#ffffff',
          borderRadius: 16,
          padding: '36px 32px 28px',
          boxShadow: '0 20px 50px rgba(15, 23, 42, 0.08)',
          border: '1px solid #e2e8f0',
        }}
      >
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <div
            style={{
              width: 48,
              height: 48,
              margin: '0 auto 14px',
              borderRadius: 12,
              background: 'linear-gradient(135deg, #4f46e5, #6366f1)',
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 22,
              fontWeight: 700,
              boxShadow: '0 8px 20px rgba(79, 70, 229, 0.28)',
            }}
          >
            Q
          </div>
          <Title level={4} style={{ margin: 0, color: '#0f172a' }}>
            Qora 工作台登录
          </Title>
          <Text type="secondary" style={{ fontSize: 12 }}>
            多机号池与视频调度控制台
          </Text>
        </div>

        <Form layout="vertical" size="large" onFinish={onFinish} autoComplete="on">
          <Form.Item
            name="username"
            label="账号"
            rules={[{ required: true, message: '请输入登录账号' }]}
          >
            <Input
              prefix={<UserOutlined style={{ color: '#94a3b8' }} />}
              placeholder="请输入账号"
              autoComplete="username"
              allowClear
            />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[{ required: true, message: '请输入登录密码' }]}
          >
            <Input.Password
              prefix={<LockOutlined style={{ color: '#94a3b8' }} />}
              placeholder="请输入密码"
              autoComplete="current-password"
            />
          </Form.Item>
          <Form.Item style={{ marginBottom: 12, marginTop: 8 }}>
            <Button
              type="primary"
              htmlType="submit"
              block
              loading={loading}
              icon={<LoginOutlined />}
              style={{ height: 42, fontWeight: 600 }}
            >
              登录控制台
            </Button>
          </Form.Item>
        </Form>

        <div style={{ textAlign: 'center', marginTop: 12, color: '#94a3b8', fontSize: 12 }}>
          <SafetyCertificateOutlined style={{ marginRight: 4 }} />
          会话受数据库密文与 HttpOnly Cookie 保护
        </div>
      </div>
    </div>
  );
}
