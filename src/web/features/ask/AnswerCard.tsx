import type { AskEntry } from './askModel';
import { factRows } from './askModel';
import { InfoIcon } from '../shared/icons';
import { PanelError } from '../shared/PanelStates';

interface AnswerCardProps {
  entry: AskEntry;
  onRetry(entry: AskEntry): void;
}

export function AnswerCard({ entry, onRetry }: AnswerCardProps) {
  const { question, state, response } = entry;
  let body;
  if (state === 'pending') {
    body = (
      <p className="muted ask__pending" role="status">
        Checking the match data...
      </p>
    );
  } else if (state === 'error') {
    body = <PanelError message={entry.error ?? 'Something went wrong. Please try again.'} onRetry={() => onRetry(entry)} />;
  } else if (response?.refused) {
    body = (
      <div className="ask__notice">
        <InfoIcon size={20} />
        <div>
          <p className="ask__notice-title">Cannot answer that one</p>
          <p className="ask__notice-text">{response.answer}</p>
        </div>
      </div>
    );
  } else if (response) {
    const rows = factRows(response.facts);
    body = (
      <div className="ask__answer">
        <p className="ask__answer-text">{response.answer}</p>
        <p className="ask__basis muted">
          {response.grounded ? `Based on the match data up to ball #${response.asOfSeq}` : 'Not fully checked against the match data'}
          {response.phrasedBy === 'llm' ? <span className="badge badge--accent ask__badge">AI phrased</span> : null}
        </p>
        {rows.length > 0 ? (
          <details className="panel-details ask__facts">
            <summary>Facts used</summary>
            <dl className="ask__facts-list">
              {rows.map((row) => (
                <div key={row.label} className="ask__fact">
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </div>
    );
  }

  return (
    <li className="ask__entry">
      <p className="ask__question">
        <span className="sr-only">You asked: </span>
        {question}
      </p>
      {body}
    </li>
  );
}
