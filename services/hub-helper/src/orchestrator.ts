/**
 * A board's orchestrator (BUILD-PLAN.md section 6): a Claude thread in the
 * board folder with the board tools. It starts with your first message on the
 * Board screen; every message carries the board's instructions, decisions,
 * context files and column counts, which the UI hides.
 */
import { orchestratorPreamble, sessionModeFor, type BoardService } from './boards.js';
import type { ChatService } from './chats.js';
import type { AttachmentRecord } from './contract.js';
import type { ThreadService } from './threads.js';

export class OrchestratorService {
  constructor(private readonly boards: BoardService, private readonly threads: ThreadService, private readonly chats: ChatService) {}

  /** The board context for a thread, if it's an orchestrator's (ChatService's prefixFor). */
  prefixFor(threadId: string): string | null {
    const boardId = this.boards.boardForOrchestratorThread(threadId);
    return boardId ? this.boards.orchestratorContext(boardId) : null;
  }

  async send(boardId: string, input: { content: string; attachments: AttachmentRecord[]; force: boolean }): Promise<{ sessionId: string }> {
    const board = this.boards.detail(boardId);
    if (board.orchestratorSessionId) {
      await this.chats.send(board.orchestratorSessionId, input);
      return { sessionId: board.orchestratorSessionId };
    }
    const role = this.boards.role(boardId, 'orchestrator');
    const mode = sessionModeFor(role);
    const context = this.boards.orchestratorContext(boardId);
    const started = await this.threads.start({
      folder: board.folder, agent: role.agent, kind: 'orchestrator', title: `${board.name} orchestrator`, role: 'orchestrator',
      ...(role.model ? { model: role.model } : {}), ...(role.effort ? { effort: role.effort } : {}),
      permissionMode: mode.permissionMode, allowedTools: mode.allowedTools,
      // One paragraph of hub lines (stripped from history like the preamble), then the context block, then your message.
      message: `{{HUB_PREAMBLE}}\n${orchestratorPreamble()}\n\n${context}\n\n${input.content}`, rawMessage: true,
    }, input.attachments.length ? { attachments: input.attachments } : {});
    this.boards.setOrchestratorThread(boardId, started.threadId);
    return { sessionId: started.cloudcliSessionId };
  }
}
