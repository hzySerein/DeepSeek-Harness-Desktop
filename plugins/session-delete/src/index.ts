/** Host half: durable, path-confined session deletion over a loopback-only RPC. */
import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'

export const name = 'session-delete'
export const inject = [
  'agents',
  'connection',
  'sessions',
  'sessionPersistence',
  'storageDomain',
  'workspaceRegistry',
]

const pendingRecord = z.object({
  directory: z.string(),
  requestedAt: z.number().int().nonnegative(),
})

type PendingRecord = z.infer<typeof pendingRecord>

const pendingDomainSpec = defineDomain({
  name: 'session_delete',
  version: 1,
  tables: { pending: domainTable<string, PendingRecord>(pendingRecord) },
})

const SESSION_LOG_NAMES = new Set(['session.jsonl', 'session.jsonl.zstd'])

/** Match the JSONL backend's injective single-segment SessionId encoding. */
export function encodeSessionId(raw: string): string {
  if (raw.length === 0) throw new Error('session id must not be empty')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let output = ''
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index)
    const character = String.fromCharCode(code)
    output += character !== '~' && /^[A-Za-z0-9._-]$/.test(character)
      ? character
      : `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return output
}

/**
 * Turn a backend location into the only directory this plugin may remove.
 * The path must be `<DSH sessions>/<project>/<encoded session id>/session.jsonl[.zstd]`.
 */
export function validatedSessionDirectory(
  sessionsRoot: string,
  sessionId: string,
  artifactPath: string,
): string {
  const root = resolve(sessionsRoot)
  const artifact = resolve(artifactPath)
  if (!SESSION_LOG_NAMES.has(basename(artifact))) {
    throw new Error(`unsupported session artifact name: ${basename(artifact)}`)
  }
  const directory = dirname(artifact)
  if (basename(directory) !== encodeSessionId(sessionId)) {
    throw new Error('session artifact directory does not match the requested session id')
  }
  const within = relative(root, directory)
  const segments = within.split(sep).filter(Boolean)
  if (within === '' || within === '..' || within.startsWith(`..${sep}`)
    || isAbsolute(within) || segments.length !== 2) {
    throw new Error('session artifact is outside the configured DSH sessions root')
  }
  return directory
}

interface DeleteResult {
  sessionId: string
  removedDirectory: string
  deferredVerification: boolean
}

class SessionDeletionService {
  private tail: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    private readonly pending: KvTable<string, PendingRecord>,
    private readonly sessionsRoot: string,
  ) {}

  start(): void {
    for (const [sessionId] of this.pending.entries()) {
      if (this.ctx.sessions.get(SessionId(sessionId)) !== undefined) continue
      void this.enqueue(() => this.finishPending(sessionId)).catch((error: unknown) => {
        this.ctx.logger.warn(`session-delete: startup cleanup for "${sessionId}" failed: ${String(error)}`)
      })
    }
    this.ctx.on('session/disposed', (session) => {
      if (this.pending.get(session.id) === undefined) return
      void this.enqueue(() => this.finishPending(session.id)).catch((error: unknown) => {
        this.ctx.logger.warn(`session-delete: final cleanup for "${session.id}" failed: ${String(error)}`)
      })
    })
  }

  delete(sessionId: string): Promise<DeleteResult> {
    return this.enqueue(() => this.deleteCore(sessionId))
  }

  pendingSessionIds(): string[] {
    return [...this.pending.entries()].map(([sessionId]) => sessionId)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => {}, () => {})
    return result
  }

  private async deleteCore(rawSessionId: string): Promise<DeleteResult> {
    if (rawSessionId.length === 0 || rawSessionId.length > 512 || rawSessionId.includes('\0')) {
      throw new Error('invalid session id')
    }
    const sessionId = SessionId(rawSessionId)
    const live = this.ctx.sessions.get(sessionId)
    const header = live?.header ?? await this.findHeader(sessionId)
    if (header === undefined) throw new Error(`session "${sessionId}" was not found`)
    const location = this.ctx.sessionPersistence.locate(header)
    if (location?.kind !== 'jsonl') {
      throw new Error('session deletion currently requires the DSH JSONL persistence backend')
    }
    const directory = validatedSessionDirectory(this.sessionsRoot, sessionId, location.path)

    // The marker lands first. A crash at any later point resumes the same
    // id/path-confined cleanup during the next DSH startup.
    await this.pending.put(sessionId, { directory, requestedAt: Date.now() })

    const agent = this.ctx.agents.get(sessionId)
    if (agent !== undefined) {
      agent.cancel({ kind: 'disposed' })
      await agent.whenIdle()
    }
    if (live !== undefined) await this.ctx.sessions.flush(live)

    await this.removeIndexes(sessionId)
    await this.removeDirectory(sessionId, directory)

    // A live AgentHandle belongs to the API proxy and cannot be torn down by
    // this plugin. Keep the marker until session/disposed (or next startup),
    // then verify the directory again so shutdown cannot resurrect the log.
    if (live === undefined) await this.pending.delete(sessionId)
    return {
      sessionId,
      removedDirectory: directory,
      deferredVerification: live !== undefined,
    }
  }

  private async findHeader(sessionId: SessionId): Promise<SessionHeader | undefined> {
    return (await this.ctx.sessionPersistence.list()).find(header => header.id === sessionId)
  }

  private async removeIndexes(sessionId: SessionId): Promise<void> {
    for (const workspace of this.ctx.workspaceRegistry.list()) {
      await workspace.detachSession(sessionId)
    }
    const projectionDomain = this.ctx.storageDomain.get('session_projcache')
    if (projectionDomain === undefined) {
      throw new Error('session projection-cache domain is not open')
    }
    await projectionDomain.table('sessions').delete(sessionId)
  }

  private async removeDirectory(sessionId: string, directory: string): Promise<void> {
    // Revalidate persisted marker values every time; the marker is data, not
    // an authorization token.
    const expectedArtifact = resolve(directory, 'session.jsonl')
    const compressedArtifact = `${expectedArtifact}.zstd`
    const candidate = basename(directory) === encodeSessionId(sessionId)
      ? compressedArtifact
      : expectedArtifact
    validatedSessionDirectory(this.sessionsRoot, sessionId, candidate)
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }

  private async finishPending(rawSessionId: string): Promise<void> {
    const record = this.pending.get(rawSessionId)
    if (record === undefined) return
    const sessionId = SessionId(rawSessionId)
    if (this.ctx.sessions.get(sessionId) !== undefined) return
    await this.removeIndexes(sessionId)
    await this.removeDirectory(sessionId, record.directory)
    await this.pending.delete(rawSessionId)
  }
}

function rpcError(code: 'bad-request' | 'internal', message: string) {
  return { ok: false as const, error: { code, message, details: { issues: [] } } }
}

/** Install the pending-delete domain and loopback RPC endpoint. */
export async function apply(ctx: Context): Promise<void> {
  const domain = await ctx.storageDomain.open(pendingDomainSpec)
  ctx.effect(() => () => domain.close(), 'session-delete: close pending domain')
  const service = new SessionDeletionService(ctx, domain.table('pending'), dshHomePath('sessions'))
  service.start()

  ctx.connection.rpc.handle('/session-delete', async (endpoint, payload) => {
    if (endpoint === 'list') {
      return { ok: true, value: { sessionIds: service.pendingSessionIds() } }
    }
    if (endpoint !== 'delete') return rpcError('bad-request', `unknown endpoint "${endpoint}"`)
    if (typeof payload !== 'object' || payload === null
      || typeof (payload as { sessionId?: unknown }).sessionId !== 'string') {
      return rpcError('bad-request', 'sessionId must be a string')
    }
    try {
      return { ok: true, value: await service.delete((payload as { sessionId: string }).sessionId) }
    } catch (error: unknown) {
      return rpcError('internal', error instanceof Error ? error.message : String(error))
    }
  }, { authority: 'loopback' })
}
