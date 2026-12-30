import React from 'react';
import { Badge, Tooltip } from '@grafana/ui';
import { formatNumber } from '../format';

export const ESTIMATE_NOTE = "Estimated by n8n from visible text. Hidden reasoning tokens aren't included, so the billed amount may be higher.";

/**
 * "11 tokens" / "1 token" for counts the provider reported, "~11 tokens" for n8n estimates. Without the unit
 * ("~11"), for places whose label already says Tokens.
 */
export function tokenLabel(total: number | null | undefined, estimated?: boolean | null, unit = true): string {
  if (total === null || total === undefined) {
    return '—';
  }
  const n = `${estimated ? '~' : ''}${formatNumber(total)}`;
  return unit ? `${n} ${total === 1 ? 'token' : 'tokens'}` : n;
}

export interface TokenCountProps {
  total: number | null | undefined;
  /** true: n8n estimate; false: reported by the provider; null/undefined: not known. */
  estimated?: boolean | null;
  prompt?: number | null;
  completion?: number | null;
  reasoning?: number | null;
  /** Who saved a run's count: shown in the tooltip. */
  source?: 'workflow' | 'derived' | 'trace' | 'none' | null;
  /** Adds "tokens" after the number (default true). */
  unit?: boolean;
  /** Shown as a purple badge (node rows) instead of plain text. */
  badge?: boolean;
  testId?: string;
}

function splitLines({ prompt, completion, reasoning }: TokenCountProps): string[] {
  const lines: string[] = [];
  if (prompt !== null && prompt !== undefined) {
    lines.push(`Prompt: ${formatNumber(prompt)}`);
  }
  if (completion !== null && completion !== undefined) {
    lines.push(`Response: ${formatNumber(completion)}`);
  }
  if (reasoning !== null && reasoning !== undefined) {
    lines.push(`Reasoning: ${formatNumber(reasoning)} (part of the response)`);
  }
  return lines;
}

export function tokenTooltip(props: TokenCountProps): string {
  const head =
    props.estimated === true ? ESTIMATE_NOTE : props.estimated === false ? 'Reported by the model provider.' : 'Not known whether this count is an n8n estimate.';
  const by =
    props.source === 'derived'
      ? ['Counted by the sidecar from the run data.']
      : props.source === 'workflow'
        ? ['Sent by the workflow.']
        : props.source === 'trace'
          ? ["Reported by the model provider, from n8n's trace."]
          : [];
  return [head, ...by, ...splitLines(props)].join('\n');
}

/** A token count that says whether it is an n8n estimate, with the prompt / response / reasoning split on hover. */
export const TokenCount: React.FC<TokenCountProps> = (props) => {
  if (props.total === null || props.total === undefined) {
    return <span data-testid={props.testId}>—</span>;
  }
  const label = tokenLabel(props.total, props.estimated, props.unit ?? true);
  const content = (
    <div style={{ whiteSpace: 'pre-line' }} data-testid={props.testId ? `${props.testId}-tooltip` : undefined}>
      {tokenTooltip(props)}
    </div>
  );
  return (
    <Tooltip content={content} placement="top">
      <span data-testid={props.testId} data-estimated={props.estimated === true ? 'true' : props.estimated === false ? 'false' : 'unknown'} tabIndex={0} aria-label={`${tokenLabel(props.total, props.estimated)}. ${tokenTooltip(props)}`}>
        {props.badge ? <Badge text={label} color="purple" /> : label}
      </span>
    </Tooltip>
  );
};
