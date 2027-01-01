import { isReasoningEffort, type ModelOptionProvider } from '@hermes/shared'
import { useCallback, useMemo } from 'react'
import type { Dispatch, SetStateAction } from 'react'

import { freezeCapabilityScope, type ProfileScope } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { setModelAssignment } from '@/hermes'
import { translateNow, useI18n } from '@/i18n'
import { surfaceModelSwitchConfirm } from '@/lib/guarded-model-switch'
import { findCatalogProvider } from '@/lib/model-options'
import { cn } from '@/lib/utils'
import { holdDiscovery } from '@/store/discovery'
import type { AuxiliaryModelsResponse, AuxiliaryTaskAssignment, ModelAssignmentRequest } from '@/types/hermes'

import { CONTROL_TEXT } from './constants'
import { ModelSelect } from './model-select'
import { useDeepLinkHighlight } from './use-deep-link-highlight'

// Built-in auxiliary tasks, in the order `_AUX_TASK_SLOTS` (hermes_cli/web_server_config.py)
// serves them. Friendly labels and hints come from i18n `m.tasks`; raw task keys (vision,
// mcp, …) are opaque to most users. Plugin-registered tasks are not listed here: the backend
// appends them to `/api/model/auxiliary` with their own `label`/`hint` (see `auxTaskRows`).
export interface AuxTaskMeta {
  key: string
  /** Server-declared copy for a plugin task; built-ins resolve through i18n instead. */
  label?: string
  hint?: string
  /** Plugin task that follows this slot until it is pinned itself. */
  inheritFrom?: string
}

const AUX_TASKS: readonly AuxTaskMeta[] = [
  { key: 'vision' },
  { key: 'compression' },
  { key: 'approval' },
  { key: 'mcp' },
  { key: 'title_generation' },
  { key: 'review' },
  { key: 'voice_chat' },
  // Same three canonical slots the backend serves but the list below used to
  // omit (#97297): triage_specifier, kanban_decomposer, profile_describer.
  { key: 'triage_specifier' },
  { key: 'kanban_decomposer' },
  { key: 'profile_describer' },
  { key: 'curator' }
]

// Keep the legacy rows first. New built-ins and plugin tasks appear only when the connected
// server advertises them. Built-ins resolve through i18n; plugins supply their own copy.
export function auxTaskRows(tasks: readonly AuxiliaryTaskAssignment[] | undefined): AuxTaskMeta[] {
  const builtin = new Set(AUX_TASKS.map(meta => meta.key))

  const extra = (tasks ?? [])
    .filter(entry => !builtin.has(entry.task))
    .map(entry => ({
      key: entry.task,
      label: entry.label || entry.task,
      hint: entry.hint || '',
      inheritFrom: entry.inherit_from || undefined
    }))

  return extra.length ? [...AUX_TASKS, ...extra] : [...AUX_TASKS]
}

/** The rows plus a label resolver that knows plugin tasks (i18n for built-ins, server copy else). */
export function useAuxTaskRows(
  tasks: readonly AuxiliaryTaskAssignment[] | undefined,
  list: { loading: boolean; visible: boolean }
) {
  const { t } = useI18n()
  const labels = t.settings.model.tasks
  const auxRows = useMemo(() => auxTaskRows(tasks), [tasks])

  // Deep link from the vision Capabilities detail (?tab=config:model&aux=vision):
  // scroll the auxiliary task row into view and flash it once the list loads.
  useDeepLinkHighlight({
    elementId: task => `aux-task-${task}`,
    param: 'aux',
    ready: task => list.visible && !list.loading && auxRows.some(meta => meta.key === task)
  })

  const auxiliaryTaskLabel = useCallback(
    (key: string) => labels[key]?.label ?? auxRows.find(meta => meta.key === key)?.label ?? key,
    [labels, auxRows]
  )

  return { auxRows, auxiliaryTaskLabel }
}

// An endpoint-only override can store "auto", but it sends to that server, not the profile's.
function displayProvider(current?: AuxiliaryTaskAssignment): string {
  const provider = current?.provider || 'auto'

  return provider === 'auto' && current?.base_url ? 'custom' : provider
}

/**
 * Route line of one auxiliary-model row: the pinned route, "auto · use main model", or, for an
 * unpinned plugin task registered with `inherit_from`, `inherits <Base> · <route it resolves to>`.
 */
export function AuxTaskRouteSummary({
  current,
  inheritLabel
}: {
  current?: AuxiliaryTaskAssignment
  inheritLabel?: string
}) {
  const { t } = useI18n()
  const m = t.settings.model
  const provider = displayProvider(current)
  const isAuto = provider === 'auto' && !current?.model
  const effective = current?.effective
  const effort = current?.reasoning_effort

  const effectiveRoute =
    effective?.provider && effective.provider !== 'auto'
      ? `${effective.provider} · ${effective.model || m.providerDefault}`
      : m.autoUseMain

  const autoLine = inheritLabel ? `${m.inheritsFrom(inheritLabel)} · ${effectiveRoute}` : m.autoUseMain

  return (
    <span className="font-mono text-[0.68rem]">
      {isAuto ? autoLine : `${provider} · ${current?.model || m.providerDefault}`}
      {current?.base_url && <span className="text-muted-foreground"> · {current.base_url}</span>}
      {effort && (
        <span className="text-muted-foreground">
          {' · '}
          {effort === 'none'
            ? `${m.reasoning} ${m.reasoningOff}`
            : isReasoningEffort(effort)
              ? t.shell.modelOptions[effort]
              : effort}
        </span>
      )}
    </span>
  )
}

/** Route that puts a pinned inheriting plugin slot back on its base: "auto" + no model on such a
 *  slot means "no preference here" (agent/auxiliary_task_config.py::_layer_over_inherited). */
export const AUX_FOLLOW_BASE: Omit<ModelAssignmentRequest, 'scope' | 'task'> = {
  model: '',
  provider: 'auto',
  reasoning_effort: null
}

const FOLLOW_MAIN = { model: '', provider: 'auto' }

/** Copy the route only for slots where auto may choose a different provider. */
export function auxMainRoute(
  main: { model: string; provider: string },
  endpointFor: (provider: string) => object,
  current?: AuxiliaryTaskAssignment
): Omit<ModelAssignmentRequest, 'scope' | 'task'> {
  if (current?.auto_uses_main) {
    return FOLLOW_MAIN
  }

  return { model: main.model, provider: main.provider, ...endpointFor(main.provider) }
}

export interface AuxDraft {
  model: string
  provider: string
  reasoningEffort: string
}

export function auxDraftFor(current: AuxiliaryTaskAssignment | undefined, main: null | Pick<AuxDraft, 'model' | 'provider'>): AuxDraft {
  const effort = current?.reasoning_effort
  const reasoningEffort = !effort || effort === 'persistent' ? '__inherit__' : effort
  const provider = displayProvider(current)

  if (current?.auto_uses_main && provider === 'auto' && !current.model) {
    return { ...FOLLOW_MAIN, reasoningEffort }
  }

  return {
    model: current?.model || main?.model || '',
    provider: provider === 'auto' ? (main?.provider ?? '') : provider,
    reasoningEffort
  }
}

export function auxDraftReady(draft: AuxDraft, current?: AuxiliaryTaskAssignment): boolean {
  return draft.provider === 'auto' ? !!current?.auto_uses_main : !!draft.provider && !!draft.model
}

export function auxDraftRoute(
  { model, provider }: AuxDraft,
  current: AuxiliaryTaskAssignment | undefined,
  endpointFor: (provider: string) => object
) {
  // An effort edit is not consent to switch from a direct endpoint to the catalog's server.
  // Leave the stored endpoint and its credentials with the backend that owns them.
  if (current?.base_url && provider === displayProvider(current) && model === current.model) {
    return { model, provider: current.provider || 'auto' }
  }

  return { model, provider, ...(provider === 'auto' ? {} : endpointFor(provider)) }
}

// The generic model API treats this name as the ambient home, not a literal profile.
const ambiguousReviewer = (scope: ProfileScope) =>
  freezeCapabilityScope(scope).profile?.trim().toLowerCase() === 'current'

/** A bulk reset touches the same reviewer as its row, even when the row isn't shown. */
export function useAuxiliaryAccess(inventory: AuxiliaryModelsResponse | null, scope: ProfileScope) {
  const ambiguous = ambiguousReviewer(scope)
  const auxiliary = useMemo(
    () => ambiguous && inventory
      ? { ...inventory, tasks: inventory.tasks.filter(row => row.task !== 'proactivity') }
      : inventory,
    [ambiguous, inventory]
  )

  const resetFor = (
    main: AuxiliaryModelsResponse['main'] | null,
    assign: (task: string, route: AuxiliaryModelsResponse['main']) => void
  ) => main && !ambiguous ? () => assign('__reset__', main) : undefined

  return { auxiliary, resetFor }
}

/** A policy or cost warning is not a saved route. Pin the hold and both calls to one owner. */
export async function savePickerAssignment(
  body: ModelAssignmentRequest,
  scope: ProfileScope,
  isStale: () => boolean
) {
  const owner = freezeCapabilityScope(scope)
  // An empty task is a bulk write, too. The backend resets its own list, not the visible rows.
  const task = body.task?.trim().toLowerCase()
  const reviewer = body.scope === 'auxiliary' && (!task || task === 'proactivity' || task === '__reset__')

  if (reviewer && ambiguousReviewer(owner)) {
    return
  }

  const failureMessage = translateNow('modelAssignment.saveFailed')
  const submit = async (request: ModelAssignmentRequest) => {
    const result = await setModelAssignment(request, owner)

    if (result.ok !== true && !result.confirm_required) {
      throw new Error(result.confirm_message || failureMessage)
    }

    return result
  }

  const finish = reviewer || body.scope === 'main' ? holdDiscovery(owner, reviewer ? 'reviewer' : 'main') : undefined
  let outcome: boolean | 'cancelled' = false

  try {
    let result = await submit(body)

    if (result.confirm_required) {
      outcome = 'cancelled'
      if (isStale()) {
        return
      }

      const applied = await surfaceModelSwitchConfirm({
        confirmMessage: result.confirm_message,
        failureMessage,
        isStale,
        model: body.model,
        owner,
        requestConfirmed: async () => {
          outcome = false
          result = await submit({ ...body, confirm_expensive_model: true })
          return result
        }
      })
      if (!applied) {
        return
      }
    }

    outcome = true
    return result
  } finally {
    // The editor may already be gone. A stale UI is not a failed backend save.
    finish?.(outcome)
  }
}

interface AuxRouteFieldsProps {
  current?: AuxiliaryTaskAssignment
  draft: AuxDraft
  label: string
  options: readonly ModelOptionProvider[]
  setDraft: Dispatch<SetStateAction<AuxDraft>>
}

export function AuxRouteFields({ current, draft, label, options, setDraft }: AuxRouteFieldsProps) {
  const { t } = useI18n()
  const provider = findCatalogProvider(options, draft.provider)
  const followsMain = current?.auto_uses_main && draft.provider === 'auto'

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        onValueChange={value => setDraft(prev => ({ ...prev, provider: value, model: '' }))}
        value={provider?.slug ?? draft.provider}
      >
        <SelectTrigger aria-label={`${label} provider`} className={cn('min-w-32', CONTROL_TEXT)}>
          <SelectValue placeholder={t.settings.model.provider} />
        </SelectTrigger>
        <SelectContent>
          {current?.auto_uses_main && <SelectItem value="auto">{t.settings.model.autoUseMain}</SelectItem>}
          {options.map(row => (
            <SelectItem key={row.slug || 'none'} value={row.slug || 'none'}>
              {row.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!followsMain && (
        <ModelSelect
          aria-label={`${label} model`}
          className="min-w-48"
          models={provider?.models ?? []}
          onValueChange={value => setDraft(prev => ({ ...prev, model: value }))}
          provider={provider}
          providerSlug={draft.provider}
          value={draft.model}
        />
      )}
    </div>
  )
}

/** "Follow <Base>" on a pinned plugin slot registered with `inherit_from`. */
export function AuxFollowBaseButton({
  baseLabel,
  disabled,
  onFollow
}: {
  baseLabel: string
  disabled: boolean
  onFollow: () => void
}) {
  const { t } = useI18n()

  return (
    <Button disabled={disabled} onClick={onFollow} size="sm" variant="text">
      {t.settings.model.followTask(baseLabel)}
    </Button>
  )
}
