import React, { useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, Button, ConfirmButton, Field, TextArea, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import type { Review, ReviewVerdict } from '../types';

interface Props {
  executionId: string;
  nodeName: string;
  runIndex: number;
  /** What the drawer shows; the sidecar keeps n8n's own copy when n8n still has the run. */
  prompt: string | null;
  answer: string | null;
  model: string | null;
  review: Review | undefined;
  client: SidecarClient;
  /** Called with the saved review, or null once it is deleted. */
  onChange: (review: Review | null) => void;
}

const clean = (s: string) => (s.trim() ? s : null);

/** Mark one AI answer good or bad, with an optional corrected answer and note. */
export const ReviewBox: React.FC<Props> = ({ executionId, nodeName, runIndex, prompt, answer, model, review, client, onChange }) => {
  const styles = useStyles2(getStyles);
  const [verdict, setVerdict] = useState<ReviewVerdict | null>(review?.verdict ?? null);
  const [corrected, setCorrected] = useState(review?.corrected_answer ?? '');
  const [note, setNote] = useState(review?.note ?? '');
  const [open, setOpen] = useState(Boolean(review?.corrected_answer || review?.note));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = verdict !== (review?.verdict ?? null) || clean(corrected) !== (review?.corrected_answer ?? null) || clean(note) !== (review?.note ?? null);
  const empty = !verdict && !clean(corrected) && !clean(note);

  const save = async (v: ReviewVerdict | null = verdict) => {
    if (!v && !clean(corrected) && !clean(note)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await client.saveReview(executionId, {
        node_name: nodeName,
        run_index: runIndex,
        verdict: v,
        corrected_answer: clean(corrected),
        note: clean(note),
        prompt,
        answer,
        model,
      });
      onChange(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const mark = (v: ReviewVerdict) => {
    const next = verdict === v ? null : v;
    setVerdict(next);
    // a verdict alone is saved at once; with a correction or note being written, Save sends all of it
    if (!open && next) {
      void save(next);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.deleteReview(executionId, nodeName, runIndex);
      setVerdict(null);
      setCorrected('');
      setNote('');
      setOpen(false);
      onChange(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.box} data-testid="review-box">
      <div className={styles.row}>
        <span className={styles.label}>Review</span>
        <Button
          size="sm"
          icon="check"
          variant={verdict === 'good' ? 'success' : 'secondary'}
          fill={verdict === 'good' ? 'solid' : 'outline'}
          aria-pressed={verdict === 'good'}
          disabled={busy}
          onClick={() => mark('good')}
          data-testid="review-good"
        >
          Good
        </Button>
        <Button
          size="sm"
          icon="times"
          variant={verdict === 'bad' ? 'destructive' : 'secondary'}
          fill={verdict === 'bad' ? 'solid' : 'outline'}
          aria-pressed={verdict === 'bad'}
          disabled={busy}
          onClick={() => mark('bad')}
          data-testid="review-bad"
        >
          Bad
        </Button>
        {!open && (
          <Button size="sm" variant="secondary" fill="text" icon="edit" onClick={() => setOpen(true)} data-testid="review-open">
            Correct / add note
          </Button>
        )}
        {review && !dirty && (
          <span className={styles.muted} data-testid="review-status">
            Saved {new Date(review.updated_at).toLocaleString()}
          </span>
        )}
        {review && (
          <ConfirmButton size="sm" confirmText="Delete review" confirmVariant="destructive" onConfirm={remove} disabled={busy}>
            <span data-testid="review-delete">Delete</span>
          </ConfirmButton>
        )}
      </div>
      {open && (
        <>
          <Field label="Corrected answer" className={styles.field}>
            <TextArea rows={4} value={corrected} onChange={(e) => setCorrected(e.currentTarget.value)} placeholder="What the answer should have been" data-testid="review-corrected" />
          </Field>
          <Field label="Note" className={styles.field}>
            <TextArea rows={2} value={note} onChange={(e) => setNote(e.currentTarget.value)} placeholder="Why it is good or bad" data-testid="review-note" />
          </Field>
          <div className={styles.row}>
            <Button size="sm" icon="save" disabled={busy || empty || !dirty} onClick={() => save()} data-testid="review-save">
              Save review
            </Button>
          </div>
        </>
      )}
      {error && (
        <Alert severity="error" title="Review not saved" className={styles.field}>
          {error}
        </Alert>
      )}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({ marginTop: theme.spacing(1), paddingTop: theme.spacing(1), borderTop: `1px dashed ${theme.colors.border.weak}` }),
  row: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), flexWrap: 'wrap' }),
  label: css({ fontWeight: theme.typography.fontWeightMedium, marginRight: theme.spacing(0.5) }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  field: css({ marginTop: theme.spacing(1), marginBottom: 0 }),
});
