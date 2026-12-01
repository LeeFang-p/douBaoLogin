import React from 'react';
import ReactDOM from 'react-dom/client';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App.jsx';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: '#0a84ff',
          colorInfo: '#0a84ff',
          colorSuccess: '#1a9c53',
          colorError: '#d7382f',
          borderRadius: 14,
          controlHeightLG: 46,
          fontSize: 14,
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
        },
        components: {
          Input: { paddingInline: 14 },
          Button: { fontWeight: 500, primaryShadow: 'none', defaultShadow: 'none' },
          Collapse: { headerPadding: '4px 0' },
        },
      }}
    >
      <AntApp>
        <App />
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
);
