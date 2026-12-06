import React from 'react';
import ReactDOM from 'react-dom/client';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App.jsx';
import './styles.css';

/* 设计令牌对齐 catcup/website 控制台：主色 #555dce 靛蓝家族，Modern tool 风格 */
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: '#555dce',
          colorInfo: '#555dce',
          colorSuccess: '#43a56c',
          colorWarning: '#e0a458',
          colorError: '#d7382f',
          colorLink: '#555dce',
          colorTextBase: '#1e2233',
          colorBgLayout: '#f4f5f9',
          borderRadius: 7,
          fontSize: 13,
          fontFamily:
            'Inter, "Microsoft YaHei UI", "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif',
        },
        components: {
          Table: {
            headerBg: '#f8f9fd',
            headerColor: '#5a6274',
            headerSplitColor: 'transparent',
            rowHoverBg: '#fafbff',
            cellPaddingBlockSM: 6,
            cellPaddingInlineSM: 10,
          },
          Menu: {
            itemBg: 'transparent',
            groupTitleFontSize: 11,
            itemMarginInline: 10,
            itemBorderRadius: 8,
          },
          Card: { paddingLG: 16 },
          Button: { fontWeight: 500, primaryShadow: 'none', defaultShadow: 'none' },
          Collapse: { headerPadding: '4px 0' },
          Descriptions: { padding: 10 },
          Statistic: { contentFontSize: 22 },
        },
      }}
    >
      <AntApp>
        <App />
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
);
