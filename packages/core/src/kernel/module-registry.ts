import {
  HubError,
  type ChannelAdapter,
  type ConsoleExtension,
  type EventSourceAdapter,
  type ModelChannel,
  type ModelProviderAdapter,
  type ToolBundle,
} from '@powerstation/shared';

/**
 * MOD-003 五大标准扩展点注册表：
 * - 禁止重复注册同 ID（抛出 MOD_DUPLICATE_ID）
 * - 为所有模块、Agent Loop 与 Web Admin 提供只读接口发现
 */
export class ModuleRegistry {
  private readonly channels = new Map<string, ChannelAdapter>();
  private readonly eventSources = new Map<string, EventSourceAdapter>();
  private readonly modelProviders = new Map<ModelChannel, ModelProviderAdapter>();
  private readonly toolBundles = new Map<string, ToolBundle>();
  private readonly consoleExtensions = new Map<string, ConsoleExtension>();

  registerChannel(adapter: ChannelAdapter): void {
    if (this.channels.has(adapter.channelId)) {
      throw new HubError('MOD_DUPLICATE_ID', `ChannelAdapter "${adapter.channelId}" already registered.`, 409);
    }
    this.channels.set(adapter.channelId, adapter);
  }

  unregisterChannel(channelId: string): void {
    this.channels.delete(channelId);
  }

  getChannel(channelId: string): ChannelAdapter | undefined {
    return this.channels.get(channelId);
  }

  listChannels(): ChannelAdapter[] {
    return Array.from(this.channels.values());
  }

  registerEventSource(adapter: EventSourceAdapter): void {
    if (this.eventSources.has(adapter.sourceId)) {
      throw new HubError('MOD_DUPLICATE_ID', `EventSourceAdapter "${adapter.sourceId}" already registered.`, 409);
    }
    this.eventSources.set(adapter.sourceId, adapter);
  }

  unregisterEventSource(sourceId: string): void {
    this.eventSources.delete(sourceId);
  }

  getEventSource(sourceId: string): EventSourceAdapter | undefined {
    return this.eventSources.get(sourceId);
  }

  listEventSources(): EventSourceAdapter[] {
    return Array.from(this.eventSources.values());
  }

  registerModelProvider(adapter: ModelProviderAdapter): void {
    if (this.modelProviders.has(adapter.channel)) {
      throw new HubError('MOD_DUPLICATE_ID', `ModelProviderAdapter "${adapter.channel}" already registered.`, 409);
    }
    this.modelProviders.set(adapter.channel, adapter);
  }

  unregisterModelProvider(channel: ModelChannel): void {
    this.modelProviders.delete(channel);
  }

  getModelProvider(channel: ModelChannel): ModelProviderAdapter | undefined {
    return this.modelProviders.get(channel);
  }

  listModelProviders(): ModelProviderAdapter[] {
    return Array.from(this.modelProviders.values());
  }

  registerToolBundle(bundle: ToolBundle): void {
    if (this.toolBundles.has(bundle.bundleId)) {
      throw new HubError('MOD_DUPLICATE_ID', `ToolBundle "${bundle.bundleId}" already registered.`, 409);
    }
    this.toolBundles.set(bundle.bundleId, bundle);
  }

  unregisterToolBundle(bundleId: string): void {
    this.toolBundles.delete(bundleId);
  }

  getToolBundle(bundleId: string): ToolBundle | undefined {
    return this.toolBundles.get(bundleId);
  }

  listToolBundles(): ToolBundle[] {
    return Array.from(this.toolBundles.values());
  }

  registerConsoleExtension(ext: ConsoleExtension): void {
    if (this.consoleExtensions.has(ext.moduleId)) {
      throw new HubError('MOD_DUPLICATE_ID', `ConsoleExtension "${ext.moduleId}" already registered.`, 409);
    }
    this.consoleExtensions.set(ext.moduleId, ext);
  }

  unregisterConsoleExtension(moduleId: string): void {
    this.consoleExtensions.delete(moduleId);
  }

  getConsoleExtension(moduleId: string): ConsoleExtension | undefined {
    return this.consoleExtensions.get(moduleId);
  }

  listConsoleExtensions(): ConsoleExtension[] {
    return Array.from(this.consoleExtensions.values());
  }
}
