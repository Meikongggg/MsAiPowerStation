import crypto from 'node:crypto';
import type {
  CanonicalBlock,
  CanonicalMessage,
  MediaAssetRef,
  ToolDefinitionSpec,
} from '@powerstation/shared';

export type IrTargetProvider = 'openai' | 'gemini' | 'ollama' | 'cli';

export interface MediaUploadHandler {
  uploadForOpenAi?: (asset: MediaAssetRef) => Promise<string>;
  uploadForGemini?: (asset: MediaAssetRef) => Promise<{ uri: string; expiresAtMs: number }>;
}

export interface CompiledIrResult {
  messages: CanonicalMessage[];
  synthesizedOrphanToolResults: number;
  strippedReasoningSignatures: number;
}

function normalizeOpenAiCallId(callId: string): string {
  if (callId.length <= 40) return callId;
  const hash = crypto.createHash('sha256').update(callId).digest('hex').slice(0, 8);
  return `${callId.slice(0, 31)}_${hash}`;
}

/**
 * Pass 1: Reasoning 签名剥离（FR-MR-03）
 * 同厂商透传 rawSignature；跨厂商一律剥离加密签名并降级为 <prior_reasoning> 纯文本。
 */
function passStripReasoningSignatures(
  messages: CanonicalMessage[],
  target: IrTargetProvider,
): { messages: CanonicalMessage[]; strippedCount: number } {
  let strippedCount = 0;
  const out: CanonicalMessage[] = [];

  for (const msg of messages) {
    const nextBlocks: CanonicalBlock[] = [];
    for (const block of msg.blocks) {
      if (block.type === 'reasoning') {
        if (block.originProvider === target) {
          nextBlocks.push(block);
        } else {
          if (block.rawSignature) strippedCount += 1;
          const trimmed = block.text.trim();
          if (trimmed) {
            nextBlocks.push({
              type: 'text',
              text: `<prior_reasoning>\n${trimmed}\n</prior_reasoning>`,
            });
          }
        }
      } else {
        nextBlocks.push(block);
      }
    }
    if (nextBlocks.length > 0) {
      out.push({ ...msg, blocks: nextBlocks });
    }
  }

  return { messages: out, strippedCount };
}

/**
 * Pass 2: Tool 轮次对齐与孤儿闭合（FR-MR-03）
 * - OpenAI 校验 tool_call_id <= 40 字符
 * - 任何缺少对应 tool_result 的悬空 tool_call 自动补合成 ToolResult("interrupted_by_channel_switch")
 */
function passAlignAndCloseToolCalls(
  messages: CanonicalMessage[],
  target: IrTargetProvider,
): { messages: CanonicalMessage[]; synthesizedCount: number } {
  const idMap = new Map<string, string>();
  const mapId = (rawId: string): string => {
    if (target !== 'openai') return rawId;
    const existing = idMap.get(rawId);
    if (existing) return existing;
    const mapped = normalizeOpenAiCallId(rawId);
    idMap.set(rawId, mapped);
    return mapped;
  };

  // Collect all answered callIds
  const answeredIds = new Set<string>();
  for (const msg of messages) {
    for (const b of msg.blocks) {
      if (b.type === 'tool_result') {
        answeredIds.add(mapId(b.callId));
      }
    }
  }

  let synthesizedCount = 0;
  const out: CanonicalMessage[] = [];

  for (const msg of messages) {
    const mappedBlocks: CanonicalBlock[] = msg.blocks.map((b) => {
      if (b.type === 'tool_call') {
        return { ...b, callId: mapId(b.callId) };
      }
      if (b.type === 'tool_result') {
        return { ...b, callId: mapId(b.callId) };
      }
      return b;
    });

    out.push({ ...msg, blocks: mappedBlocks });

    if (msg.role === 'assistant') {
      const orphanCalls = mappedBlocks.filter(
        (b): b is Extract<CanonicalBlock, { type: 'tool_call' }> =>
          b.type === 'tool_call' && !answeredIds.has(b.callId),
      );
      if (orphanCalls.length > 0) {
        synthesizedCount += orphanCalls.length;
        out.push({
          msgId: `${msg.msgId}_orphan_close`,
          sessionId: msg.sessionId,
          role: 'tool',
          tainted: msg.tainted,
          createdAtMs: msg.createdAtMs,
          blocks: orphanCalls.map((call) => ({
            type: 'tool_result' as const,
            callId: call.callId,
            toolName: call.toolName,
            isError: true,
            content: 'interrupted_by_channel_switch',
          })),
        });
      }
    }
  }

  return { messages: out, synthesizedCount };
}

/**
 * Pass 3: 角色归一化（合并相邻同角色 user/assistant 消息）
 */
function passNormalizeRoles(messages: CanonicalMessage[]): CanonicalMessage[] {
  const out: CanonicalMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === msg.role && (msg.role === 'user' || msg.role === 'assistant')) {
      prev.blocks = [...prev.blocks, ...msg.blocks];
    } else {
      out.push({ ...msg, blocks: [...msg.blocks] });
    }
  }
  return out;
}

/**
 * Pass 4A: 按目标厂商裁剪不支持的 JSON Schema 关键字（如 Gemini 不接受 additionalProperties / $schema）
 */
export function sanitizeJsonSchemaForVendor(
  schema: Record<string, unknown>,
  target: IrTargetProvider,
): Record<string, unknown> {
  if (target !== 'gemini') return schema;
  const forbidden = new Set(['additionalProperties', '$schema', 'default']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (forbidden.has(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeJsonSchemaForVendor(v as Record<string, unknown>, target);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? sanitizeJsonSchemaForVendor(item as Record<string, unknown>, target)
          : item,
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function sanitizeToolsForVendor(
  tools: ToolDefinitionSpec[],
  target: IrTargetProvider,
): ToolDefinitionSpec[] {
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      ...t,
      inputJsonSchema: sanitizeJsonSchemaForVendor(t.inputJsonSchema, target),
    }));
}

/**
 * Pass 4B: 媒体懒上传与 48h Gemini URI 过期自动重传（FR-MR-03）
 */
export async function resolveMediaAssetForTarget(
  asset: MediaAssetRef,
  target: IrTargetProvider,
  uploader?: MediaUploadHandler,
  nowMs = Date.now(),
): Promise<{ ref: string; refreshed: boolean; updatedAsset: MediaAssetRef }> {
  if (target === 'cli' || target === 'ollama') {
    return { ref: asset.localPath, refreshed: false, updatedAsset: asset };
  }

  if (target === 'gemini') {
    const expired =
      !asset.providerRefs.geminiFileUri ||
      (asset.providerRefs.geminiExpiresAtMs !== undefined &&
        nowMs >= asset.providerRefs.geminiExpiresAtMs);
    if (!expired && asset.providerRefs.geminiFileUri) {
      return { ref: asset.providerRefs.geminiFileUri, refreshed: false, updatedAsset: asset };
    }
    if (uploader?.uploadForGemini) {
      const uploaded = await uploader.uploadForGemini(asset);
      const updatedAsset: MediaAssetRef = {
        ...asset,
        providerRefs: {
          ...asset.providerRefs,
          geminiFileUri: uploaded.uri,
          geminiExpiresAtMs: uploaded.expiresAtMs,
        },
      };
      return { ref: uploaded.uri, refreshed: true, updatedAsset };
    }
    return { ref: asset.localPath, refreshed: false, updatedAsset: asset };
  }

  // OpenAI
  if (asset.providerRefs.openaiFileId) {
    return { ref: asset.providerRefs.openaiFileId, refreshed: false, updatedAsset: asset };
  }
  if (uploader?.uploadForOpenAi) {
    const fileId = await uploader.uploadForOpenAi(asset);
    const updatedAsset: MediaAssetRef = {
      ...asset,
      providerRefs: {
        ...asset.providerRefs,
        openaiFileId: fileId,
      },
    };
    return { ref: fileId, refreshed: true, updatedAsset };
  }
  return { ref: asset.localPath, refreshed: false, updatedAsset: asset };
}

/**
 * 完整执行 Canonical IR 跨厂商无损编译 3 道核心消息 Pass
 */
export function compileCanonicalIrForVendor(
  messages: CanonicalMessage[],
  target: IrTargetProvider,
): CompiledIrResult {
  const p1 = passStripReasoningSignatures(messages, target);
  const p2 = passAlignAndCloseToolCalls(p1.messages, target);
  const normalized = passNormalizeRoles(p2.messages);
  return {
    messages: normalized,
    synthesizedOrphanToolResults: p2.synthesizedCount,
    strippedReasoningSignatures: p1.strippedCount,
  };
}
