import React from 'react';
import { Descriptions, Statistic, Tag, Tooltip, Typography } from 'antd';

const { Title, Paragraph } = Typography;

/**
 * 跨视图共享的版式组件库（对齐 catcup/website 控制台风格）：
 * - PageHeader     页面玻璃吸顶头：状态 Tag + 标题 + 副标题
 * - StatsRow       KPI 连体面板：一格一指标，分隔线相连，tabular-nums 大数字
 * - SectionHeader  卡片区块头：图标徽标 + 标题/描述 + 右侧动作
 * - MetricGrid     密集信息网格：antd Descriptions 承载，label+value 一行一条
 * - EmptyHint      紧凑空态提示
 */

const TONE_TAG = {
  idle: 'default',
  ok: 'success',
  success: 'success',
  busy: 'processing',
  warn: 'warning',
  bad: 'error',
  error: 'error',
  net: 'processing',
  pending: 'default',
};

export function PageHeader({ status, tone = 'idle', title, subtitle, extra }) {
  return (
    <header className="masthead">
      <div className="masthead-main">
        <Title level={3} className="title">{title}</Title>
        {subtitle ? (
          <Paragraph className="subtitle" type="secondary">{subtitle}</Paragraph>
        ) : null}
      </div>
      <div className="masthead-side">
        {status ? (
          <Tag className="masthead-status" color={TONE_TAG[tone] || 'default'} bordered={false}>
            <span className={`status-dot status-${tone}`} />
            {status}
          </Tag>
        ) : null}
        {extra}
      </div>
    </header>
  );
}

export function StatsRow({ items }) {
  return (
    <div className="stats-row">
      {items.map((item, i) => {
        const node = (
          <div
            className={`stat-chip${item.warn ? ' warn' : ''}${item.tone ? ` tone-${item.tone}` : ''}`}
            style={{ '--stagger': `${i * 40}ms` }}
            key={item.label}
          >
            <Statistic
              value={item.value ?? 0}
              title={item.label}
              valueStyle={{
                fontSize: 28,
                fontWeight: 700,
                letterSpacing: '-0.6px',
                fontVariantNumeric: 'tabular-nums',
                lineHeight: 1.15,
                color: item.warn
                  ? '#d97706'
                  : item.tone === 'ok'
                    ? '#16a34a'
                    : item.tone === 'bad'
                      ? '#dc2626'
                      : item.tone === 'busy'
                        ? '#2563eb'
                        : item.tone === 'info'
                          ? '#7c3aed'
                          : item.tone === 'accent'
                            ? '#4f46e5'
                            : 'var(--ink)',
              }}
            />
          </div>
        );
        return item.hint ? (
          <Tooltip key={`${item.label}-tip`} title={item.hint} placement="top">
            {node}
          </Tooltip>
        ) : (
          node
        );
      })}
    </div>
  );
}

export function SectionHeader({ icon, badge, tone, avatar, title, desc, action }) {
  return (
    <div className="section-head">
      {icon ? (
        <span className={badge ? `section-badge ${tone || ''}` : 'section-icon'}>{icon}</span>
      ) : null}
      {avatar}
      <div className="section-title">
        <h2>{title}</h2>
        {desc ? <p>{desc}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** 密集信息网格：items = [{ icon, label, value, span }]，底层 antd Descriptions。 */
export function MetricGrid({ items, column = 2, size = 'small' }) {
  return (
    <Descriptions
      className="metric-grid"
      size={size}
      column={{ xs: 1, sm: column, md: column }}
      bordered
      items={items.map((it, i) => ({
        key: `${it.label}-${i}`,
        label: (
          <span className="metric-label">
            {it.icon}
            {it.label}
          </span>
        ),
        children: <span className={`metric-value mono${it.small ? ' small' : ''}`}>{it.value ?? '—'}</span>,
        span: it.span,
      }))}
    />
  );
}

export function EmptyHint({ icon, title, sub }) {
  return (
    <div className="empty-hint">
      {icon ? <span className="empty-hint-icon">{icon}</span> : null}
      <p className="empty-hint-title">{title}</p>
      {sub ? <p className="empty-hint-sub">{sub}</p> : null}
    </div>
  );
}
