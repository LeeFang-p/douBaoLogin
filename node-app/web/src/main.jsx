import React from 'react';
import ReactDOM from 'react-dom/client';
import { App as AntApp, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App.jsx';
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

/* 统一高密度运维控制台视觉体系：AntD 5 compactAlgorithm + Indigo/Slate 设计令牌 */
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ConfigProvider
        locale={zhCN}
        theme={{
          algorithm: theme.compactAlgorithm,
          token: {
            colorPrimary: '#4f46e5',
            colorInfo: '#4f46e5',
            colorSuccess: '#16a34a',
            colorWarning: '#d97706',
            colorError: '#dc2626',
            colorLink: '#4f46e5',
            colorTextBase: '#0f172a',
            colorBgLayout: '#f5f7fb',
            borderRadius: 8,
            fontSize: 13,
            fontFamily:
              'Inter, "Microsoft YaHei UI", "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif',
          },
          components: {
            Table: {
              headerBg: '#f8fafc',
              headerColor: '#475569',
              headerSplitColor: 'transparent',
              rowHoverBg: '#f8faff',
              cellPaddingBlockSM: 5,
              cellPaddingInlineSM: 8,
            },
            Menu: {
              itemBg: 'transparent',
              subMenuItemBg: 'rgba(255,255,255,0.03)',
              groupTitleFontSize: 11,
              itemMarginInline: 8,
              itemBorderRadius: 8,
              itemHeight: 36,
            },
            Card: { paddingLG: 14 },
            Button: { fontWeight: 500, primaryShadow: 'none', defaultShadow: 'none' },
            Collapse: { headerPadding: '4px 0' },
            Descriptions: { padding: 8 },
            Statistic: { contentFontSize: 22 },
          },
        }}
      >
        <AntApp>
          <App />
        </AntApp>
      </ConfigProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
