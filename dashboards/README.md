# Importable dashboards

Ready-to-import dashboards for any Grafana 11 or later. In Grafana, open **Dashboards → New → Import**, upload the JSON file (or paste its contents), and fill in the fields the import form asks for.

| File | What it shows | Needs |
| --- | --- | --- |
| [`n8n-observability.json`](n8n-observability.json) | Executions table, error groups, recent failures and the execution/node drawer, through the **n8n Execution & Node Inspector** panel. | The telemetry sidecar running, and the `n8n-execution-inspector-panel` plugin installed. |
| [`n8n-executions-sqlite.json`](n8n-executions-sqlite.json) | Success, error and cancelled counts, plus the 100 most recent executions with a link to each one in n8n. It reads n8n's own database directly, so no sidecar is needed. | n8n on SQLite, plus the [SQLite datasource](https://grafana.com/grafana/plugins/frser-sqlite-datasource/) (`frser-sqlite-datasource`). |

## n8n Observability

1. Install the panel plugin. Build it from [`grafana-plugin/`](../grafana-plugin/) and mount `grafana-plugin/dist` into Grafana's plugins directory. It is unsigned, so allow it with `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=n8n-execution-inspector-panel`. Restart Grafana after installing it.
2. Start the sidecar (see the main [README](../README.md#quick-start)).
3. Import `n8n-observability.json`. In the **Sidecar URL** field, enter the URL your *browser* uses to reach the sidecar, for example `http://localhost:4000`. The panel calls the sidecar from the browser, not from the Grafana server.

To change the URL later, open **Dashboard settings → Variables → sidecar_url**.

## n8n Executions (SQLite)

1. Install the SQLite datasource. For example, set `GF_PLUGINS_PREINSTALL=frser-sqlite-datasource` on the Grafana container.
2. Give Grafana read access to n8n's `database.sqlite`. With Docker, mount n8n's data volume into the Grafana container read-only, for example `n8n_data:/n8n-data:ro`.
3. Add a SQLite datasource whose path points at that file, for example `/n8n-data/database.sqlite`.
4. Import `n8n-executions-sqlite.json` and pick that datasource in the **n8n SQLite database** field.
5. If n8n isn't on `http://localhost:5678`, set the **n8n URL** box at the top of the dashboard, which builds the "View in n8n" links. To make the change permanent, save the dashboard.

This dashboard reads n8n's internal `execution_entity` table. It only works with SQLite (not Postgres), and the table can change between n8n versions.
