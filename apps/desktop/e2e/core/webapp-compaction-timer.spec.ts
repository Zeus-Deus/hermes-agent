/**
 * "Summarizing thread" times the compaction, not the turn.
 *
 * Auto-compaction fires mid-turn, between model calls, and a long autonomous turn
 * compacts again and again. The status row used to count from the turn's start,
 * so a summary that had been running for seconds read "Summarizing thread 623:45"
 * ten hours into a turn.
 *
 * Here a real in-place compaction fires inside a turn that is already old: the
 * turn's first model call is held until the transcript's own quiet timer has
 * counted past TURN_AGE_S, then its tool round pushes the request over the
 * calibrated threshold and the summary request is held open. While it is held,
 * the row must read "Summarizing thread" with a clock near zero that keeps
 * ticking from the compaction's start, not the turn's age. Releasing the summary
 * resumes the turn and retires the label.
 *
 * Real gateway, real Webapp renderer; only the model is scripted. Linux, like the
 * other Webapp journeys; needs `pnpm run build:webapp` and a Chromium Playwright
 * can launch.
 */
import fs from 'node:fs'
import path from 'node:path'

import { expect, type Locator, type Page, test } from '@playwright/test'

import { composer, recordWebSockets, send, webappLaunchLink, withWebapp } from './harness'
import { gate, type Step } from './provider'

const nonce = Math.random()
  .toString(36)
  .slice(2, 8)
  .replace(/[^a-z0-9]/g, 'x')
  .padEnd(4, 'q')

const U = (n: number) => `U${n}-ctimer${nonce}`
const A = (n: number) => `A${n}-ctimer${nonce}`

// Same budget as lineage-compaction-prompt.spec.ts (rough estimator ≈ chars/4
// over the calibrated base request): two history turns stay under the threshold,
// the tool round of the third crosses it exactly once.
const HISTORY_CHARS = 24_000
const ROUND_CHARS = 48_000
const HEADROOM_TOKENS = 18_000

// How old the turn is, at least, when compaction starts. The old row would show
// at least this; the fixed row shows the compaction's own few seconds.
const TURN_AGE_S = 20
const FRESH_COMPACTION_MAX_S = 10

function filler(tag: string, chars: number): string {
  const out: string[] = []
  let len = 0

  for (let i = 0; len < chars; i++) {
    const word = `${tag}${i}`
    out.push(word)
    len += word.length + 1
  }

  return out.join(' ')
}

const compressionYaml = (thresholdTokens: number) =>
  [
    'compression:',
    '  in_place: true',
    `  threshold_tokens: ${thresholdTokens}`,
    '  tail_mode: legacy',
    '  protect_first_n: 0',
    '  protect_last_n: 2',
    ''
  ].join('\n')

/** `0:42` / `42s` → seconds. */
function parseTimer(text: string): null | number {
  const clock = /^(\d+):(\d{2})$/.exec(text.trim())

  if (clock) {
    return Number(clock[1]) * 60 + Number(clock[2])
  }

  const secs = /^(\d+)s$/.exec(text.trim())

  return secs ? Number(secs[1]) : null
}

const activeRow = (page: Page): Locator =>
  page.locator('[data-slot="aui_turn-activity"][data-state="active"]').filter({ visible: true }).first()

async function rowState(page: Page): Promise<{ label: string; seconds: null | number }> {
  const row = activeRow(page)

  if ((await row.count()) === 0) {
    return { label: '', seconds: null }
  }

  const label = (await row.getAttribute('aria-label').catch(() => '')) ?? ''
  const timer =
    (await row
      .locator('[data-slot="activity-timer"]')
      .first()
      .textContent()
      .catch(() => '')) ?? ''

  return { label, seconds: parseTimer(timer) }
}

async function settled(page: Page) {
  await expect
    .poll(() => page.locator('[data-slot="composer-root"] button[aria-label="Stop"]').count(), {
      timeout: 90_000,
      message: 'turn never settled'
    })
    .toBe(0)
}

test('the Summarizing thread timer counts from the compaction, not from the turn start', async () => {
  test.setTimeout(420_000)

  await withWebapp('webapp-compaction-timer', async (sandbox, provider, browser) => {
    const configPath = path.join(sandbox.hermesHome, 'config.yaml')
    const baseConfig = fs.readFileSync(configPath, 'utf8')
    const writeThreshold = (tokens: number) => fs.writeFileSync(configPath, `${baseConfig}\n${compressionYaml(tokens)}`)

    // No compaction while calibrating.
    writeThreshold(250_000)

    const ageGate = gate()
    const summaryHold = gate()
    const resumeHold = gate()

    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage()
      const ws = recordWebSockets(page)
      const viewport = page.locator('[data-slot="aui_thread-viewport"]').filter({ visible: true }).first()
      await page.goto(webappLaunchLink(sandbox))
      await expect(composer(page)).toBeVisible({ timeout: 180_000 })

      await test.step('calibrate the threshold from the real base request', async () => {
        provider.script(U(0), [{ text: [`${A(0)} `, 'calibrated'] }])
        await send(page, `${U(0)} calibrate`, 'Enter', ws)
        await expect(viewport).toContainText(A(0), { timeout: 120_000 })
        await settled(page)
        const calibration = provider.completions.find(c => c.marker === U(0))
        expect(calibration, 'calibration request reached the provider').toBeTruthy()
        const base = Math.ceil(JSON.stringify({ m: calibration!.body.messages, t: calibration!.body.tools }).length / 4)
        writeThreshold(base + HEADROOM_TOKENS)

        // A fresh chat builds a fresh agent, which reads the calibrated config.
        await page.evaluate(() => {
          window.location.hash = '#/'
        })
        await expect(viewport).not.toContainText(A(0), { timeout: 30_000 })
      })

      // The summary request is keyed by the first marker it summarizes (U1), so
      // U1's single step answers both U1's own turn and, later, the summary.
      const u1: Step[] = [{ text: [`${A(1)} `, 'short ', 'reply'] }]
      provider.script(U(1), u1)
      provider.script(U(2), [{ text: [`${A(2)} `, 'short ', 'reply'] }])

      await test.step('two history turns that stay under the threshold', async () => {
        for (const n of [1, 2]) {
          await send(page, `${U(n)} ${filler(`f${n}w`, HISTORY_CHARS)}`, 'Enter', ws)
          await expect(viewport).toContainText(A(n), { timeout: 120_000 })
          await settled(page)
        }
      })

      // From here on, a summary of this chat is held until released.
      u1[0].holdBeforeFinish = summaryHold

      provider.script(U(3), [
        {
          text: [`${A(3)}i `, filler('p', ROUND_CHARS)],
          holdAfterFirstChunk: ageGate,
          toolCalls: [
            {
              name: 'todo_list',
              args: { todos: [{ id: '1', content: `${U(5)} draft the report`, status: 'in_progress' }] }
            }
          ]
        },
        { text: [`${A(3)} `, 'resumed'] }
      ])
      // After an in-place compaction the last user row is the task-list snapshot (first marker U5).
      // Its reply is held after the first chunk so the label is checked while the turn is still live.
      provider.script(U(5), [
        { text: [`${A(5)} `, 'resumed ', 'after ', 'compaction'], holdAfterFirstChunk: resumeHold }
      ])

      const sentAt = Date.now()
      await send(page, `${U(3)} plan it`, 'Enter', ws)
      await provider.streamStarted(U(3))
      let quietS = 0

      await test.step(`the turn is at least ${TURN_AGE_S}s old before compaction starts`, async () => {
        // The quiet row counts from the turn's last output, which is no earlier
        // than its start: once it reads TURN_AGE_S, the turn is at least that old.
        await expect
          .poll(
            async () => {
              quietS = (await rowState(page)).seconds ?? -1

              return quietS
            },
            { timeout: 120_000, message: 'quiet timer never reached the turn age' }
          )
          .toBeGreaterThanOrEqual(TURN_AGE_S)
        ageGate.open()
      })

      await test.step('while the summary runs, the row times the compaction', async () => {
        await expect
          .poll(async () => (await rowState(page)).label, {
            timeout: 120_000,
            message: 'the row never named the compaction'
          })
          .toBe('Summarizing thread')

        const first = await rowState(page)
        const turnAgeS = (Date.now() - sentAt) / 1000
        const reading = `compaction timer ${first.seconds}s; turn quiet for ${quietS}s before it, ~${turnAgeS.toFixed(1)}s since send`
        test.info().annotations.push({ type: 'timer', description: reading })
        // Evidence frame: follow the tail so the row is not under the composer.
        const toBottom = page.getByRole('button', { name: /scroll to bottom/i })

        if (await toBottom.isVisible().catch(() => false)) {
          await toBottom.click()
          await expect(toBottom).toBeHidden({ timeout: 5_000 })
        }

        await activeRow(page).scrollIntoViewIfNeeded()
        await page.screenshot({ path: test.info().outputPath('summarizing-thread-row.png') })

        expect(first.seconds, 'the timer is readable').not.toBeNull()
        expect(first.seconds!, 'the timer reads the compaction, not the turn age').toBeLessThanOrEqual(
          FRESH_COMPACTION_MAX_S
        )

        // Still live: it keeps counting from the compaction start while the summary is held.
        await expect
          .poll(async () => (await rowState(page)).seconds ?? -1, { timeout: 30_000 })
          .toBeGreaterThanOrEqual(first.seconds! + 3)
        const later = await rowState(page)
        expect(later.label).toBe('Summarizing thread')
        expect(later.seconds!, 'still the compaction, not the turn').toBeLessThan(TURN_AGE_S)
      })

      await test.step('the summary lands, the turn resumes, and the label retires', async () => {
        summaryHold.open()
        await provider.streamStarted(U(5))
        // The resumed reply is held mid-stream: the turn is still live, so the
        // row could still show — it must no longer name the compaction.
        await expect
          .poll(async () => (await rowState(page)).label, {
            timeout: 60_000,
            message: 'the compaction label outlived the compaction'
          })
          .not.toBe('Summarizing thread')
        await expect(page.locator('[data-slot="composer-root"] button[aria-label="Stop"]')).toHaveCount(1)

        resumeHold.open()
        await settled(page)
        await expect(viewport).toContainText(A(5), { timeout: 60_000 })

        const summaries = provider.completions.filter(c =>
          JSON.stringify(c.body.messages ?? '').includes('context checkpoint')
        )
        expect(summaries.length, 'exactly one compaction summary was requested').toBe(1)
        expect(summaries[0].finished && !summaries[0].aborted, 'the held summary was answered').toBe(true)
      })
    } finally {
      ageGate.open()
      summaryHold.open()
      resumeHold.open()
    }
  })
})
