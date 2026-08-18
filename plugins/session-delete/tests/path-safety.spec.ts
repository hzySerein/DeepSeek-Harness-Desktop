import { describe, expect, it } from 'vitest'
import { dirname, join, resolve } from 'node:path'
import { encodeSessionId, validatedSessionDirectory } from '../src/index.ts'

describe('session deletion path safety', () => {
  it('encodes traversal and separators into one safe segment', () => {
    expect(encodeSessionId('../a\\b')).toBe('..~002Fa~005Cb')
    expect(encodeSessionId('normal-session_1')).toBe('normal-session_1')
    expect(encodeSessionId('.')).toBe('~002E')
  })

  it('accepts only the exact two-level JSONL session directory', () => {
    const root = resolve('C:/isolated-dsh/sessions')
    const id = 'session-123'
    const artifact = join(root, 'project', id, 'session.jsonl.zstd')
    expect(validatedSessionDirectory(root, id, artifact)).toBe(dirname(artifact))
  })

  it('rejects a mismatched id, unsupported file, and path outside the root', () => {
    const root = resolve('C:/isolated-dsh/sessions')
    expect(() => validatedSessionDirectory(
      root,
      'session-a',
      join(root, 'project', 'session-b', 'session.jsonl.zstd'),
    )).toThrow(/does not match/)
    expect(() => validatedSessionDirectory(
      root,
      'session-a',
      join(root, 'project', 'session-a', 'notes.txt'),
    )).toThrow(/unsupported/)
    expect(() => validatedSessionDirectory(
      root,
      'session-a',
      resolve('C:/outside/project/session-a/session.jsonl.zstd'),
    )).toThrow(/outside/)
  })
})
