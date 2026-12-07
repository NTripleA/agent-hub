'use client';

/**
 * Claude's multiple-choice questions (AskUserQuestion), answered with buttons, as Claude Code shows them in VS Code:
 * each question's options (one, or several when it allows), plus your own answer. The picked labels go back to Claude.
 */
import { useState } from 'react';

import type { AskedQuestion } from '@contract';

export function QuestionCard({ questions, busy, onAnswer }: { questions: AskedQuestion[]; busy: boolean; onAnswer: (answers: Record<string, string>) => void }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const answerFor = (question: AskedQuestion) => [...(picked[question.question] ?? []), other[question.question]?.trim() ?? ''].filter(Boolean).join(', ');
  const ready = questions.every((question) => answerFor(question));
  const pick = (question: AskedQuestion, label: string) => {
    setPicked((current) => {
      const now = current[question.question] ?? [];
      const next = question.multiSelect ? (now.includes(label) ? now.filter((entry) => entry !== label) : [...now, label]) : now.includes(label) ? [] : [label];
      return { ...current, [question.question]: next };
    });
    if (!question.multiSelect) {
      setOther((current) => ({ ...current, [question.question]: '' }));
    }
  };
  return (
    <form className="questions" onSubmit={(event) => {
      event.preventDefault();
      if (ready) {
        onAnswer(Object.fromEntries(questions.map((question) => [question.question, answerFor(question)])));
      }
    }}>
      {questions.map((question, index) => (
        <fieldset key={question.question} className="question">
          <legend>
            {question.header ? <span className="question-tag">{question.header}</span> : null}
            <span className="question-text">{question.question}</span>
            {question.multiSelect ? <span className="muted small"> · pick any</span> : null}
          </legend>
          <div className="question-options" role={question.multiSelect ? 'group' : 'radiogroup'} aria-label={question.question}>
            {question.options.map((option) => {
              const on = (picked[question.question] ?? []).includes(option.label);
              return (
                <button key={option.label} type="button" className="question-option" aria-pressed={on} disabled={busy} onClick={() => pick(question, option.label)}>
                  <span className="question-label">{option.label}</span>
                  {option.description ? <span className="question-desc">{option.description}</span> : null}
                </button>
              );
            })}
          </div>
          <label className="visually-hidden" htmlFor={`q-other-${index}`}>Your own answer to: {question.question}</label>
          <input id={`q-other-${index}`} className="input input-wide" placeholder="Or type your own answer" value={other[question.question] ?? ''} disabled={busy}
            onChange={(event) => {
              const value = event.target.value;
              setOther((current) => ({ ...current, [question.question]: value }));
              if (!question.multiSelect && value.trim()) {
                setPicked((current) => ({ ...current, [question.question]: [] }));
              }
            }} />
        </fieldset>
      ))}
      <div className="buttons">
        <button type="submit" className="btn btn-primary btn-small" disabled={busy || !ready}>{questions.length > 1 ? 'Send answers' : 'Send answer'}</button>
        <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => onAnswer({})}>Skip</button>
      </div>
    </form>
  );
}
