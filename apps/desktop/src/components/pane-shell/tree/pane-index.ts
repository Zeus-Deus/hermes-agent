import { registry } from '@/contrib/registry'
import type { Contribution } from '@/contrib/types'

const indexes = new WeakMap<readonly Contribution[], ReadonlyMap<string, Contribution>>()

/** The registry replaces the resolved snapshot when a pane is added, removed
 *  or replaced. Index that exact snapshot, including its enabled/when filter,
 *  so sizing, keyboard order and dock adoption can all walk tabs in one pass. */
export function registeredPanes(panes = registry.getArea('panes')): ReadonlyMap<string, Contribution> {
  let index = indexes.get(panes)

  if (!index) {
    index = new Map(panes.map(pane => [pane.id, pane]))
    indexes.set(panes, index)
  }

  return index
}
