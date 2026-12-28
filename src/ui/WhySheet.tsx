import { useState } from 'react';
import type { CoachExplanation } from '../core/offlineTemplates.ts';
import { MAX_FOLLOWUP_CHARS } from '../core/sanitizer.ts';

interface WhySheetProps {
  explanation: CoachExplanation;
  loading: boolean;
  errorMessage: string | null;
  hasApiKey: boolean;
  onFollowUp: (question: string) => void;
  onClose: () => void;
}

export function WhySheet({
  explanation,
  loading,
  errorMessage,
  hasApiKey,
  onFollowUp,
  onClose,
}: WhySheetProps) {
  const [question, setQuestion] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim().slice(0, MAX_FOLLOWUP_CHARS);
    if (!trimmed || loading) return;
    onFollowUp(trimmed);
    setQuestion('');
  };

  const badgeLabel =
    explanation.source === 'llm'
      ? 'AI Coach'
      : explanation.source === 'cache'
        ? 'Cached AI'
        : 'Offline';

  return (
    <section className="why-sheet" aria-label="Move explanation">
      <div className="why-header">
        <div className="why-headline">
          {loading ? 'Analyzing position…' : explanation.headline}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className={`why-badge ${explanation.source !== 'offline' ? 'llm' : ''}`}>
            {badgeLabel}
          </span>
          <button
            type="button"
            className="why-retry-btn"
            onClick={onClose}
            aria-label="Close explanation"
          >
            ×
          </button>
        </div>
      </div>

      {loading ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '4px 0' }}>
          <div className="skeleton-line" />
          <div className="skeleton-line short" />
          <div className="skeleton-line" style={{ width: '82%' }} />
        </div>
      ) : (
        <>
          <p className="why-body">{explanation.why_it_worked_or_failed}</p>
          <p className="why-idea">{explanation.better_move_idea}</p>
        </>
      )}

      {!loading && errorMessage && (
        <div className="why-error-row">
          <span>{errorMessage}</span>
        </div>
      )}

      {hasApiKey && (
        <form className="followup-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="followup-input"
            maxLength={MAX_FOLLOWUP_CHARS}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask why not a move…"
            disabled={loading}
          />
          <button
            type="submit"
            className="pill-btn pill-why"
            disabled={loading || !question.trim()}
          >
            Ask
          </button>
        </form>
      )}
    </section>
  );
}
