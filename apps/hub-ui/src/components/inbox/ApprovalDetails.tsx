'use client';

/**
 * What exactly the agent asked to do. You approve this input and nothing
 * else: for Claude the grant matches it exactly; for Codex the hub runs this
 * argv once (BUILD-PLAN.md section 4).
 */
import type { ApprovalView } from '@contract';
import { clock, countdown } from '@/lib/time';
import { useNow } from '@/lib/use-media';

const AGENT = { claude: 'Claude Code', codex: 'Codex' } as const;

type Fields = Record<string, unknown>;
const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

function ToolInput({ approval }: { approval: ApprovalView }) {
  const input = (approval.input ?? {}) as Fields;
  if (approval.source === 'agent_request') {
    // Codex: a parsed, allowlisted command the hub runs itself without a shell.
    const argv = Array.isArray(input.argv) ? (input.argv as string[]) : null;
    const steps = Array.isArray(input.steps) ? (input.steps as string[][]) : null;
    const notes = Array.isArray(input.notes) ? (input.notes as string[]) : [];
    return (
      <>
        {input.kind === 'install_deps' && steps ? (
          <pre className="code" data-testid="exact-input">{steps.map((step) => step.join(' ')).join('\n')}</pre>
        ) : (
          <pre className="code" data-testid="exact-input">{str(input.summary) ?? argv?.join(' ') ?? approval.summary}</pre>
        )}
        {notes.map((note) => <p key={note} className="status-line live" data-testid="install-note">{note}</p>)}
        <dl className="kv">
          {str(input.cwd) ? <><dt>Runs in</dt><dd className="mono">{String(input.cwd)}</dd></> : null}
          <dt>How</dt><dd>Run once by the hub, as you, without a shell. Codex gets the output as its next message.</dd>
        </dl>
      </>
    );
  }
  switch (approval.tool_name) {
    case 'Bash':
      return (
        <>
          <pre className="code" data-testid="exact-input">{str(input.command) ?? ''}</pre>
          {str(input.description) ? <p className="muted">{String(input.description)}</p> : null}
          {input.run_in_background ? <p className="muted">Runs in the background.</p> : null}
        </>
      );
    case 'Write':
      return (
        <>
          <dl className="kv"><dt>File</dt><dd className="mono">{str(input.file_path)}</dd></dl>
          <pre className="code" data-testid="exact-input">{str(input.content) ?? ''}</pre>
        </>
      );
    case 'Edit':
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? (input.edits as Fields[]) : [input];
      return (
        <>
          <dl className="kv"><dt>File</dt><dd className="mono">{str(input.file_path)}</dd></dl>
          {edits.map((edit, index) => (
            <div key={index} className="field" data-testid="exact-input">
              <span className="label">Replace</span>
              <pre className="code diff-old">{str(edit.old_string) ?? ''}</pre>
              <span className="label">With{edit.replace_all ? ' (every occurrence)' : ''}</span>
              <pre className="code diff-new">{str(edit.new_string) ?? ''}</pre>
            </div>
          ))}
        </>
      );
    }
    default:
      return <pre className="code" data-testid="exact-input">{JSON.stringify(approval.input, null, 2)}</pre>;
  }
}

/** One sentence on where the approval stands and what approving does. */
export function approvalStatus(approval: ApprovalView, now: number): { tone: 'live' | 'paused' | 'done' | 'error'; text: string } {
  const agent = AGENT[approval.agent];
  switch (approval.status) {
    case 'live': {
      const left = approval.timeout_at ? countdown(approval.timeout_at, now) : null;
      return {
        tone: 'live',
        text: left
          ? `${agent} is waiting on this right now. If nobody answers in ${left}, the hub pauses the session (it never denies on its own).`
          : `${agent} is waiting on this right now.`,
      };
    }
    case 'interrupting':
      return { tone: 'paused', text: 'Pausing the session. You can approve as soon as it has stopped.' };
    case 'waiting':
      return approval.source === 'agent_request'
        ? { tone: 'paused', text: `${agent} paused for your OK. Approving runs this command once and sends ${agent} the output.` }
        : { tone: 'paused', text: `Paused${approval.interrupted_at ? ' because nobody answered in time' : ''}. Approving resumes the same session and allows this exact action once.` };
    case 'resuming':
      return { tone: 'done', text: approval.source === 'agent_request' ? 'Approved. Sending the result to Codex.' : 'Approved. The session is continuing.' };
    case 'done':
      if (approval.result) {
        const outcome = approval.result.error ? `couldn’t start (${approval.result.error})` : approval.result.timedOut ? 'timed out' : `exit ${approval.result.exitCode ?? approval.result.signal}`;
        return { tone: approval.result.exitCode === 0 ? 'done' : 'error', text: `Approved and run once: ${outcome}. ${agent} got the output.` };
      }
      return approval.decided_via === 'cloudcli'
        ? { tone: 'done', text: 'Answered in CloudCLI.' }
        : { tone: 'done', text: approval.decision === 'deny' ? 'Denied.' : 'Approved.' };
    case 'rejected':
      return { tone: 'done', text: 'Sent back. Nothing ran.' };
    case 'expired':
    case 'cancelled':
      return { tone: 'done', text: 'No longer needed: the session moved on.' };
  }
}

export function ApprovalDetails({ approval }: { approval: ApprovalView }) {
  const now = useNow();
  const status = approvalStatus(approval, now);
  const output = approval.result ? [approval.result.stdout, approval.result.stderr].filter(Boolean).join('\n').trim() : '';
  return (
    <>
      <div className={`status-line ${status.tone}`} role="status" data-testid="approval-status">{status.text}</div>
      {approval.questions ? null : (
        <div className="field">
          <span className="label">{AGENT[approval.agent]} asks to run{approval.source === 'live_prompt' ? ` (${approval.tool_name})` : ''}</span>
          <ToolInput approval={approval} />
        </div>
      )}
      {approval.reason ? <dl className="kv"><dt>Why</dt><dd>{approval.reason}</dd></dl> : null}
      {approval.result ? (
        <div className="field">
          <span className="label">Output{approval.result.timedOut ? ' (timed out)' : ''}</span>
          <pre className="code" data-testid="run-output">{output || '(no output)'}</pre>
        </div>
      ) : null}
      {approval.timeout_at && approval.status === 'live' ? (
        <span className="hint">Asked {clock((now - Date.parse(approval.received_at)) / 1000)} ago.</span>
      ) : null}
    </>
  );
}
