import crypto from 'node:crypto';
import type {
  CanonicalMessage,
  ModelGatewayRequest,
  ToolDefinitionSpec,
  WorkingState,
} from '@powerstation/shared';

export interface ActiveSkillIndexEntry {
  name: string;
  description: string;
  projectScope?: string;
}

export interface FrozenSessionL2Snapshot {
  sessionId: string;
  userProfileSummary: string;
  projectSummary?: string;
  activeSkills: ActiveSkillIndexEntry[];
  frozenAtMs: number;
}

export interface AssemblePromptInput {
  sessionId: string;
  l0SystemPrompt: string;
  tools: ToolDefinitionSpec[];
  l2Snapshot: FrozenSessionL2Snapshot;
  taskAnchor?: string;
  activatedSkillSops?: string[];
  workingState?: WorkingState;
  summaryChunks?: string[];
  recentMessages: CanonicalMessage[];
  volatileMeta?: {
    nowIso?: string;
    budgetHint?: string;
    gitStatusShort?: string;
    ragSnippets?: string[];
  };
  latestUserText?: string;
}

export interface AssembledPromptOutput {
  systemBlocks: ModelGatewayRequest['systemBlocks'];
  tools: ToolDefinitionSpec[];
  messages: CanonicalMessage[];
  volatileTailText: string;
  coldPrefixSha256: string;
}

/**
 * T2.6 六层冷热单调 Prompt Caching 编排器（FR-MR-04）：
 * L0 (静态系统指令) -> L1 (字典序固定工具) -> L2 (会话冻结快照)
 * -> L3 (Task Anchor / SOP / WorkingState / Append-Only Summary_Chunks)
 * -> L4 (Append-Only 完整近期对话) -> L5 (Volatile Tail 末尾瞬态元信息与最新用户输入)
 */
export class SixLayerPromptAssembler {
  private readonly frozenL2Cache = new Map<string, FrozenSessionL2Snapshot>();

  freezeL2ForSession(
    sessionId: string,
    builder: () => Omit<FrozenSessionL2Snapshot, 'sessionId' | 'frozenAtMs'>,
    forceReload = false,
  ): FrozenSessionL2Snapshot {
    const existing = this.frozenL2Cache.get(sessionId);
    if (existing && !forceReload) return existing;

    const built = builder();
    const sortedSkills = [...built.activeSkills].sort((a, b) => a.name.localeCompare(b.name));
    const snap: FrozenSessionL2Snapshot = {
      sessionId,
      userProfileSummary: built.userProfileSummary.trim(),
      ...(built.projectSummary ? { projectSummary: built.projectSummary.trim() } : {}),
      activeSkills: sortedSkills,
      frozenAtMs: Date.now(),
    };
    this.frozenL2Cache.set(sessionId, snap);
    return snap;
  }

  clearSessionSnapshot(sessionId: string): void {
    this.frozenL2Cache.delete(sessionId);
  }

  assemble(input: AssemblePromptInput): AssembledPromptOutput {
    // L0: strictly static (no timestamps or dynamic variables)
    const l0SystemPrompt = input.l0SystemPrompt.trim();

    // L1: deterministically sorted by tool.name
    const tools = [...input.tools].sort((a, b) => a.name.localeCompare(b.name));

    // L2: frozen session snapshot (no updated_at / version)
    const l2Parts: string[] = [];
    if (input.l2Snapshot.userProfileSummary) {
      l2Parts.push(`<user_profile>\n${input.l2Snapshot.userProfileSummary}\n</user_profile>`);
    }
    if (input.l2Snapshot.projectSummary) {
      l2Parts.push(`<project_summary>\n${input.l2Snapshot.projectSummary}\n</project_summary>`);
    }
    if (input.l2Snapshot.activeSkills.length > 0) {
      const skillLines = [...input.l2Snapshot.activeSkills]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => `- ${s.name}: ${s.description}`);
      l2Parts.push(`<available_skills>\n${skillLines.join('\n')}\n</available_skills>`);
    }
    const l2FrozenProfileAndSkillsIndex = l2Parts.join('\n\n');

    // L3: Task Anchor + activated SOPs + WorkingState + append-only summary chunks
    const l3Parts: string[] = [];
    if (input.taskAnchor) {
      l3Parts.push(`<task_anchor>\n${input.taskAnchor.trim()}\n</task_anchor>`);
    }
    if (input.activatedSkillSops && input.activatedSkillSops.length > 0) {
      l3Parts.push(`<active_skill_sops>\n${input.activatedSkillSops.join('\n---\n')}\n</active_skill_sops>`);
    }
    if (input.workingState) {
      l3Parts.push(`<working_state>\n${JSON.stringify(input.workingState, null, 2)}\n</working_state>`);
    }
    if (input.summaryChunks && input.summaryChunks.length > 0) {
      const chunkText = input.summaryChunks
        .map((c, idx) => `<summary_chunk index="${idx + 1}">\n${c}\n</summary_chunk>`)
        .join('\n');
      l3Parts.push(chunkText);
    }
    const l3TaskAnchorAndWorkingState = l3Parts.join('\n\n');

    // L5: Volatile Tail (strictly at the end, never written back into L0-L2)
    const l5Parts: string[] = [];
    if (input.volatileMeta?.nowIso) {
      l5Parts.push(`[Time] ${input.volatileMeta.nowIso}`);
    }
    if (input.volatileMeta?.budgetHint) {
      l5Parts.push(`[Budget] ${input.volatileMeta.budgetHint}`);
    }
    if (input.volatileMeta?.gitStatusShort) {
      l5Parts.push(`[GitStatus]\n${input.volatileMeta.gitStatusShort}`);
    }
    if (input.volatileMeta?.ragSnippets && input.volatileMeta.ragSnippets.length > 0) {
      l5Parts.push(`[MemoryRecall]\n${input.volatileMeta.ragSnippets.join('\n---\n')}`);
    }
    if (input.latestUserText) {
      l5Parts.push(input.latestUserText);
    }
    const volatileTailText = l5Parts.join('\n\n');

    // Compute cold prefix SHA-256 across L0 + L1 + L2
    const coldPayload = JSON.stringify({
      l0: l0SystemPrompt,
      l1: tools,
      l2: l2FrozenProfileAndSkillsIndex,
    });
    const coldPrefixSha256 = crypto.createHash('sha256').update(coldPayload).digest('hex');

    return {
      systemBlocks: {
        l0SystemPrompt,
        l2FrozenProfileAndSkillsIndex,
        l3TaskAnchorAndWorkingState,
      },
      tools,
      messages: input.recentMessages,
      volatileTailText,
      coldPrefixSha256,
    };
  }
}
