import type { Page } from '@playwright/test';
import { test, expect } from '@grafana/plugin-e2e';

const row = {
  id: 1,
  execution_id: '1042',
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  status: 'error',
  outcome_tag: 'error',
  failed_node: 'Format Reply',
  error_message: "Cannot read properties of undefined (reading 'text')",
  error_stack: null,
  error_signature: "Cannot read properties of undefined (reading '<str>')",
  duration_ms: 2500,
  token_count: 32,
  mode: 'webhook',
  execution_url: null,
  retry_of: null,
  metadata: null,
  has_error_event: true,
  has_run_event: true,
  started_at: null,
  finished_at: Date.now() - 60_000,
  ts: Date.now() - 60_000,
  n8n_url: 'http://localhost:5678/workflow/wf_ai_1/executions/1042',
};

const stats = {
  total: 1,
  total_tokens: 32,
  avg_duration_ms: 2500,
  by_status: [{ status: 'error', count: 1 }],
  by_outcome: [{ outcome_tag: 'error', count: 1 }],
  workflows: [{ workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', count: 1, error_count: 1, avg_duration_ms: 2500, total_tokens: 32 }],
  error_groups: [{ error_signature: row.error_signature, sample_message: row.error_message, count: 1, workflow_count: 1, last_seen: row.ts }],
};

const inspection = {
  execution: { id: '1042', workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', status: 'error', mode: 'webhook', started_at: null, stopped_at: null, duration_ms: 2500, retry_of: null, last_node_executed: 'Format Reply', error: { message: row.error_message, node: 'Format Reply' } },
  nodes: [
    { name: 'Webhook', type: 'n8n-nodes-base.webhook', run_index: 0, start_time: 1, execution_time_ms: 2, status: 'success', error: null, input: [], output: [{ connection: 'main', index: 0, items: [{ json: { chatInput: 'hi' } }], total: 1, truncated: false }], llm: null },
    { name: 'Format Reply', type: 'n8n-nodes-base.set', run_index: 0, start_time: 10, execution_time_ms: 5, status: 'error', error: { message: 'boom', description: null }, input: [], output: [], llm: null },
  ],
  llm_summary: { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  n8n_url: row.n8n_url,
};

/** Mock the telemetry sidecar so tests do not depend on a running sidecar/n8n. */
async function mockSidecar(page: Page) {
  await page.route('http://localhost:4000/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/executions') {
      return route.fulfill({ json: { total: 1, items: [row] } });
    }
    if (url.pathname === '/api/stats') {
      return route.fulfill({ json: stats });
    }
    if (url.pathname === '/api/n8n/execution/1042') {
      return route.fulfill({ json: inspection });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
}

test('renders executions from the sidecar', async ({ gotoPanelEditPage, readProvisionedDashboard, page }) => {
  await mockSidecar(page);
  const dashboard = await readProvisionedDashboard({ fileName: 'dashboard.json' });
  const panelEditPage = await gotoPanelEditPage({ dashboard, id: '1' });
  const inspector = panelEditPage.panel.locator.getByTestId('n8n-inspector');
  await expect(inspector.getByTestId('execution-row')).toHaveCount(1);
  await expect(inspector.getByTestId('execution-row')).toContainText('Support Bot');
  await expect(inspector.getByTestId('execution-row')).toContainText('Format Reply');
});

test('opens the node inspector drawer with an Open in n8n link', async ({ gotoPanelEditPage, readProvisionedDashboard, page }) => {
  await mockSidecar(page);
  const dashboard = await readProvisionedDashboard({ fileName: 'dashboard.json' });
  const panelEditPage = await gotoPanelEditPage({ dashboard, id: '1' });
  await panelEditPage.panel.locator.getByTestId('execution-row').first().click();
  await expect(page.getByTestId('node-row')).toHaveCount(2);
  await expect(page.getByRole('link', { name: /open in n8n/i })).toHaveAttribute('href', row.n8n_url);
});

test('shows error groups in the groups view', async ({ gotoPanelEditPage, readProvisionedDashboard, page }) => {
  await mockSidecar(page);
  const dashboard = await readProvisionedDashboard({ fileName: 'dashboard.json' });
  const panelEditPage = await gotoPanelEditPage({ dashboard, id: '2' });
  await expect(panelEditPage.panel.locator.getByTestId('error-group-row')).toContainText('<str>');
});
