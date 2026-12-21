import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { IPty } from 'node-pty'
import { TerminalPtyPool, type PtySpawnFn } from './pty-pool.ts'
import {
  TerminalSnapshotBuffer,
  compactCarriageReturns,
  compactTerminalReplay,
} from './terminal-snapshot.ts'

function replayEndsWithThemeNotify(text: string): boolean {
  const lastOn = text.lastIndexOf('\x1b[?2031h')
  if (lastOn < 0) return false
  const lastOff = text.lastIndexOf('\x1b[?2031l')
  return lastOn > lastOff
}

describe('TerminalSnapshotBuffer & compactTerminalReplay', () => {
  test('truncates stale pre-clear output across 2J+3J clear variants and RIS while keeping fresh content', () => {
    const stale = 'stale-line-1\r\nstale-line-2\r\n'.repeat(20)

    assert.equal(compactTerminalReplay(`${stale}\x1b[2J\x1b[3Jfresh-a`), 'fresh-a')
    assert.equal(compactTerminalReplay(`${stale}\x1b[3J\x1b[2Jfresh-b`), 'fresh-b')
    assert.equal(compactTerminalReplay(`${stale}\x1b[H\x1b[2J\x1b[3Jfresh-c`), 'fresh-c')
    assert.equal(compactTerminalReplay(`${stale}\x1b[2J\x1b[H\x1b[3Jfresh-d`), 'fresh-d')
    assert.equal(compactTerminalReplay(`${stale}\x1b[2J\x1b[3J\x1b[Hfresh-e`), 'fresh-e')
    assert.equal(compactTerminalReplay(`${stale}\x1b[2J\x1b[1;1H\x1b[3Jfresh-f`), 'fresh-f')
    assert.equal(compactTerminalReplay(`${stale}\x1b[3J\x1b[2J\x1b[0m\x1b[Hfresh-g`), 'fresh-g')
    assert.equal(compactTerminalReplay(`${stale}\x1bcfresh-ris`), 'fresh-ris')

    // Preserves non-home cursor positioning immediately following full clear
    assert.equal(compactTerminalReplay(`${stale}\x1b[2J\x1b[3J\x1b[5;10Hpositioned`), '\x1b[5;10Hpositioned')
  })

  test('preserves DECSET 2031 theme-notify, bracketed paste, focus reporting, and mouse modes across screen clears', () => {
    const stream =
      '\x1b[?2031h\x1b[?2004h\x1b[?1004h\x1b[?1000;1006h' +
      'old boot logs\r\n'.repeat(30) +
      '\x1b[2J\x1b[3J\x1b[H' +
      'BIU CLI ready\r\n'

    const snap = compactTerminalReplay(stream)
    assert.equal(snap.includes('old boot logs'), false)
    assert.ok(snap.endsWith('BIU CLI ready\r\n'))
    assert.equal(replayEndsWithThemeNotify(snap), true)
    assert.ok(snap.includes('\x1b[?2004h'))
    assert.ok(snap.includes('\x1b[?1004h'))
    assert.ok(snap.includes('\x1b[?1000h'))
    assert.ok(snap.includes('\x1b[?1006h'))

    // Combined DECSET sequence (`\x1b[?2004;2031h`) still emits canonical standalone `\x1b[?2031h`
    const combinedSnap = compactTerminalReplay('\x1b[?2004;2031hgarbage\x1b[2J\x1b[3Jclean')
    assert.equal(replayEndsWithThemeNotify(combinedSnap), true)
    assert.ok(combinedSnap.includes('\x1b[?2004h'))
    assert.ok(combinedSnap.endsWith('clean'))

    // Disabling DECSET 2031 before clear or after clear ensures theme-notify is NOT active
    const disabledBefore = compactTerminalReplay('\x1b[?2031h\x1b[?2031lold\x1b[2J\x1b[3Jclean')
    assert.equal(replayEndsWithThemeNotify(disabledBefore), false)

    const disabledAfter = compactTerminalReplay('\x1b[?2031hold\x1b[2J\x1b[3J\x1b[?2031lclean')
    assert.equal(replayEndsWithThemeNotify(disabledAfter), false)

    // RIS (`\x1bc`) resets all terminal modes to default
    const afterRis = compactTerminalReplay('\x1b[?2031h\x1b[?2004hold\x1bcclean-after-ris')
    assert.equal(afterRis, 'clean-after-ris')
    assert.equal(replayEndsWithThemeNotify(afterRis), false)
  })

  test('compacts repeated alt-screen 2J redraws while preserving alt-screen + DECSET 2031, and keeps normal scrollback after exiting alt-screen', () => {
    // Still inside alt-screen: earlier alt-screen frames are dropped
    let altStream = '\x1b[?2031h\x1b[?1049h'
    for (let i = 1; i <= 50; i += 1) {
      altStream += `\x1b[2J\x1b[Hframe-${i}-content`
    }
    const altSnap = compactTerminalReplay(altStream)
    assert.equal(altSnap.includes('frame-1-content'), false)
    assert.equal(altSnap.includes('frame-49-content'), false)
    assert.ok(altSnap.includes('frame-50-content'))
    assert.ok(altSnap.includes('\x1b[?1049h'))
    assert.equal(replayEndsWithThemeNotify(altSnap), true)

    // Exited alt-screen: normal screen scrollback before alt-screen is NOT dropped by alt-screen 2J
    const exitedAltStream =
      'normal-before\r\n' +
      '\x1b[?1049h\x1b[2J\x1b[Hvim-screen\x1b[?1049l' +
      'normal-after\r\n'
    const exitedSnap = compactTerminalReplay(exitedAltStream)
    assert.ok(exitedSnap.includes('normal-before\r\n'))
    assert.ok(exitedSnap.includes('normal-after\r\n'))
  })

  test('collapses redundant carriage-return spinner/progress runs safely without corrupting ANSI or UTF-8', () => {
    // 1. Classic 500-frame braille spinner -> single final frame
    const spinnerFrames: string[] = []
    const glyphs = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    for (let i = 0; i < 500; i += 1) {
      spinnerFrames.push(`\x1b[36m${glyphs[i % glyphs.length]} Loading ${i}%\x1b[0m`)
    }
    spinnerFrames.push('\x1b[32m✓ Loaded 你好🚀\x1b[K\x1b[0m')
    const rawSpinner = `${spinnerFrames.join('\r')}\r\nnext line\r\n`
    const compacted = compactCarriageReturns(rawSpinner)

    assert.equal(compacted, '\x1b[32m✓ Loaded 你好🚀\x1b[K\x1b[0m\r\nnext line\r\n')
    assert.ok(compacted.length < rawSpinner.length / 20)

    // 2. Carries unclosed SGR color from dropped frames when final frame does not reset
    const colorCarry = compactCarriageReturns('\x1b[33m10%\r50%\r100%\r\n')
    assert.equal(colorCarry, '\x1b[33m100%\r\n')

    // 3. Preserves OSC / DECSET / cursor-move barriers without dropping them
    const withBarrier = compactCarriageReturns('\x1b]0;my-title\x07\x1b[?2031h\rstep 1\rstep 2\rstep 3\r\n')
    assert.ok(withBarrier.includes('\x1b]0;my-title\x07'))
    assert.ok(withBarrier.includes('\x1b[?2031h'))
    assert.equal(withBarrier.includes('step 1'), false)
    assert.equal(withBarrier.includes('step 2'), false)
    assert.ok(withBarrier.includes('step 3\r\n'))

    // 4. Preserves trailing CR when nothing overwrote it yet
    assert.equal(compactCarriageReturns('prompt> \r'), 'prompt> \r')

    // 5. Preserves single partial-line overwrite (shorter without EL)
    assert.equal(compactCarriageReturns('abcdef\rXY\r\n'), 'abcdef\rXY\r\n')

    // 6. Leaves normal CRLF output untouched
    const normal = 'line-1\r\nline-2\r\nline-3'
    assert.equal(compactCarriageReturns(normal), normal)
  })

  test('TerminalSnapshotBuffer preserves evicted modes across chunk boundaries and never splits UTF-8 surrogate pairs', () => {
    const buf = new TerminalSnapshotBuffer({ maxBytes: 64 })

    // Split `\x1b[?2031h` across two chunks that will later be evicted
    buf.append('\x1b[?203')
    buf.append('1h\x1b[?2004h')
    // Push enough data to evict the initial mode chunks
    buf.append('a'.repeat(40))
    buf.append('b'.repeat(40))

    assert.ok(buf.bytes <= 64)
    const snap = buf.getSnapshot()
    assert.equal(replayEndsWithThemeNotify(snap), true)
    assert.ok(snap.includes('\x1b[?2004h'))
    assert.ok(snap.includes('b'.repeat(40)))

    // Split escape sequence straddling the eviction boundary:
    // Chunk 1 (`\x1b[?203`) is evicted while Chunk 2 (`1hhello`) is still retained in `chunks`.
    const boundaryBuf = new TerminalSnapshotBuffer({ maxBytes: 10 })
    boundaryBuf.append('\x1b[?203') // 6 bytes
    boundaryBuf.append('1hhello') // 7 bytes -> total 13 > 10 => evicts chunk 1 while keeping chunk 2!
    const boundarySnap = boundaryBuf.getSnapshot()
    assert.equal(boundarySnap, '\x1b[?2031hhello')
    assert.equal(replayEndsWithThemeNotify(boundarySnap), true)

    // Mid-suffix mode toggle: active mode before clear/eviction must still be prepended
    // even if the suffix later toggles that mode off and back on mid-stream.
    const toggleBuf = new TerminalSnapshotBuffer({ maxBytes: 40 })
    toggleBuf.append('\x1b[?1049h\x1b[?2031h')
    toggleBuf.append('x'.repeat(20)) // evicted alongside mode prefix once next chunk arrives
    toggleBuf.append('alt1\x1b[?1049lnorm\x1b[?1049halt2')
    const toggleSnap = toggleBuf.getSnapshot()
    assert.ok(
      toggleSnap.startsWith('\x1b[?1049h'),
      `expected leading \\x1b[?1049h before alt1, got: ${JSON.stringify(toggleSnap)}`,
    )
    assert.equal(replayEndsWithThemeNotify(toggleSnap), true)
    assert.ok(toggleSnap.includes('alt1\x1b[?1049lnorm\x1b[?1049halt2'))

    // Oversized single chunk full of 4-byte emojis: stays <= maxBytes and produces zero lone surrogates
    const emojiBuf = new TerminalSnapshotBuffer({ maxBytes: 40 })
    emojiBuf.append('🚀🔥✨🎉'.repeat(50))
    assert.ok(emojiBuf.bytes <= 40)
    const emojiSnap = emojiBuf.getSnapshot()
    // Ensure valid UTF-16 (no lone leading/trailing surrogate)
    for (let i = 0; i < emojiSnap.length; i += 1) {
      const code = emojiSnap.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = emojiSnap.charCodeAt(i + 1)
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'expected valid surrogate pair')
        i += 1
      } else {
        assert.ok(code < 0xdc00 || code > 0xdfff, 'unexpected lone low surrogate')
      }
    }
    assert.ok(emojiSnap.length > 0)
  })

  test('TerminalPtyPool.getSnapshot flushes pending micro-batch and returns compacted snapshot', () => {
    let dataListener: ((data: string) => void) | null = null
    const spawnFn: PtySpawnFn = () =>
      ({
        pid: 4242,
        cols: 80,
        rows: 24,
        process: 'mock',
        handleFlowControl: false,
        onData: (cb: (data: string) => void) => {
          dataListener = cb
          return { dispose: () => {} }
        },
        onExit: () => ({ dispose: () => {} }),
        write: () => {},
        resize: () => {},
        kill: () => {},
        pause: () => {},
        resume: () => {},
        clear: () => {},
      }) as unknown as IPty

    const pool = new TerminalPtyPool({ spawnFn, outputBatchMs: 50 })
    pool.createOrGet({ id: 'snap-pool-1' })

    const liveOutputs: string[] = []
    const att = pool.attach('snap-pool-1', (ev) => {
      if (ev.type === 'output') liveOutputs.push(ev.data)
    })
    assert.ok(att)

    assert.equal(pool.getSnapshot('missing-id'), null)

    dataListener!('\x1b[?2031hold-line\r\n')
    dataListener!('\x1b[2J\x1b[3J\x1b[H')
    dataListener!('⠋ 1%\r⠙ 2%\r⠹ 3%\rDone!\r\n')

    // Last two chunks are still in the 50ms output batch; getSnapshot flushes them first
    assert.equal(liveOutputs.length, 1)
    const snap = pool.getSnapshot('snap-pool-1')
    assert.equal(snap, '\x1b[?2031hDone!\r\n')
    assert.equal(replayEndsWithThemeNotify(snap!), true)
    assert.equal(liveOutputs.length, 2)

    // Subsequent attach also receives compacted replay
    const att2 = pool.attach('snap-pool-1', () => {})
    assert.equal(att2?.replay, '\x1b[?2031hDone!\r\n')

    att.detach()
    att2?.detach()
    pool.destroyAll()
  })
})
