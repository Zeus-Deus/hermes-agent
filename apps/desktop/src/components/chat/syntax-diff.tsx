'use client'

/**
 * The syntax-highlighted compact diff body, split out of diff-lines.tsx so the
 * highlighter chunk loads lazily on first use instead of on the cold-start
 * path. diff-lines.tsx reaches this through `React.lazy` with a plain
 * `DiffBody` fallback.
 */
import type { CSSProperties } from 'react'
import { Fragment, useMemo, useRef } from 'react'

import { type DiffLine, diffLineClass, plainDiffRuns } from '@/components/chat/diff-lines'
import { chunkLines, type LineChunk } from '@/components/chat/fixed-row-window'
import { highlightDualTokens, type ThemedToken } from '@/components/chat/highlight-engine'
import { useSeenOnce } from '@/hooks/use-seen-once'

/** A token's `htmlStyle` (`font-style: italic`, …) as a React style object. */
function tokenStyle(token: ThemedToken): CSSProperties | undefined {
  if (!token.htmlStyle) {
    return undefined
  }

  return Object.fromEntries(
    Object.entries(token.htmlStyle).map(([property, value]) => [
      property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value
    ])
  )
}

// The compact scroller is only 12rem high. Tokenize the whole edit once so
// multiline syntax is correct, but don't leave thousands of styled spans in
// the chat just because the reader scrolled past a card. Unseen rows keep
// their text, tint and geometry for find, selection and horizontal scrolling.
const CHUNK_LINES = 16

function DiffChunk({ chunk, tokens }: { chunk: LineChunk<DiffLine>; tokens: ThemedToken[][] }) {
  const ref = useRef<HTMLSpanElement>(null)
  const seen = useSeenOnce(ref, chunk.start > 0, {
    rootMargin: '96px 0px',
    rootSelector: '[data-slot="file-diff-panel"]'
  })

  const highlighted = chunk.start === 0 || seen
  const lines = highlighted ? chunk.lines : plainDiffRuns(chunk.lines)
  const rows = lines.map(({ kind, text }, offset) => {
    const index = chunk.start + offset
    const row = highlighted ? tokens[index] : undefined

    return (
      <Fragment key={index}>
        {index > 0 && '\n'}
        <span className={diffLineClass(kind)}>
          {row
            ? row.map(token => (
                <span key={token.offset} style={tokenStyle(token)}>
                  {token.content}
                </span>
              ))
            : text}
        </span>
      </Fragment>
    )
  })

  return chunk.start === 0 ? (
    rows
  ) : (
    <span className="grid" ref={ref}>
      {rows}
    </span>
  )
}

export default function SyntaxDiff({ language, lines }: { language: string; lines: DiffLine[] }) {
  const { fg, tokens } = useMemo(
    () => highlightDualTokens(lines.map(line => line.text).join('\n'), language),
    [language, lines]
  )
  const chunks = useMemo(() => chunkLines(lines, CHUNK_LINES), [lines])

  return (
    <pre className="shiki" style={{ backgroundColor: 'transparent', color: fg, margin: 0 }}>
      <code>
        {chunks.map(chunk => (
          <DiffChunk chunk={chunk} key={chunk.start} tokens={tokens} />
        ))}
      </code>
    </pre>
  )
}
