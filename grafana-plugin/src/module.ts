import { PanelPlugin } from '@grafana/data';
import { InspectorPanel } from './components/InspectorPanel';
import type { InspectorOptions } from './types';

export const plugin = new PanelPlugin<InspectorOptions>(InspectorPanel).setNoPadding().setPanelOptions((builder) =>
  builder
    .addTextInput({
      path: 'sidecarUrl',
      name: 'Sidecar URL',
      description: 'Telemetry sidecar URL as reachable from the browser. Dashboard variables are supported.',
      defaultValue: 'http://localhost:4000',
      category: ['Connection'],
    })
    .addTextInput({
      path: 'readToken',
      name: 'Read token',
      description:
        'Optional sidecar READ_TOKEN. Stored in the dashboard JSON, so treat it as a soft gate, not a secret.',
      defaultValue: '',
      category: ['Connection'],
    })
    .addTextInput({
      path: 'n8nPublicUrl',
      name: 'n8n public URL override',
      description: 'Base URL for "Open in n8n" links. Leave empty to use the sidecar N8N_PUBLIC_URL.',
      defaultValue: '',
      category: ['Connection'],
    })
    .addRadio({
      path: 'defaultView',
      name: 'Default view',
      defaultValue: 'executions',
      settings: {
        options: [
          { value: 'executions', label: 'Executions' },
          { value: 'groups', label: 'Error groups' },
          { value: 'compare', label: 'Compare' },
          { value: 'cost', label: 'Cost' },
        ],
      },
      category: ['Display'],
    })
    .addBooleanSwitch({ path: 'showStats', name: 'Show summary stats', defaultValue: true, category: ['Display'] })
    .addNumberInput({
      path: 'pageSize',
      name: 'Page size',
      defaultValue: 100,
      settings: { min: 10, max: 1000, integer: true },
      category: ['Display'],
    })
    .addTextInput({
      path: 'workflowFilter',
      name: 'Workflow filter',
      description: 'Comma separated workflow ids or names, e.g. $workflow. Empty = all workflows.',
      defaultValue: '',
      category: ['Filters'],
    })
    .addTextInput({
      path: 'defaultStatus',
      name: 'Default status filter',
      description: 'Comma separated statuses preselected when the panel loads, e.g. error.',
      defaultValue: '',
      category: ['Filters'],
    })
    .addNumberInput({
      path: 'autoRefreshSeconds',
      name: 'Auto refresh (seconds)',
      description: 'Poll the sidecar on an interval (min 5). 0 = only on time range change or the refresh button.',
      defaultValue: 0,
      settings: { min: 0, integer: true },
      category: ['Filters'],
    })
);
