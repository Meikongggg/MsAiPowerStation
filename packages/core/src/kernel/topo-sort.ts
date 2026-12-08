import { HubError } from '@powerstation/shared';

export interface TopoNode {
  id: string;
  dependencies: readonly string[];
}

/**
 * Kahn 拓扑排序（MOD-001）：
 * - 返回依赖在前的启动顺序
 * - 缺失依赖或检测到循环依赖时 Fail-Fast 抛出 MOD_CIRCULAR_DEPENDENCY / CFG_VALIDATION_FAILED
 */
export function topoSortModules(nodes: readonly TopoNode[]): string[] {
  const nodeMap = new Map<string, TopoNode>();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      throw new HubError('MOD_DUPLICATE_ID', `Duplicate module id "${node.id}" in DAG.`, 409);
    }
    nodeMap.set(node.id, node);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    for (const dep of node.dependencies) {
      if (!nodeMap.has(dep)) {
        throw new HubError(
          'CFG_VALIDATION_FAILED',
          `Module "${node.id}" depends on missing or disabled module "${dep}".`,
          422,
        );
      }
      dependents.get(dep)!.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const sorted: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    const nextList = dependents.get(current) ?? [];
    for (const next of nextList) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (sorted.length !== nodes.length) {
    const remaining = nodes.map((n) => n.id).filter((id) => !sorted.includes(id));
    throw new HubError(
      'MOD_CIRCULAR_DEPENDENCY',
      `Circular module dependency detected involving: ${remaining.join(', ')}`,
      500,
    );
  }

  return sorted;
}
