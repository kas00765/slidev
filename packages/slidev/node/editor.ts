import type { Result } from 'tinyexec'
import { Buffer } from 'node:buffer'
import { resolve as resolveNativePath } from 'node:path'
import process from 'node:process'
import { yellow } from 'ansis'
import { NonZeroExitError, normalizeSpawnCommand, x } from 'tinyexec'

const MAX_CAPTURED_STDERR_BYTES = 16 * 1024
const isWindows = process.platform === 'win32'

export interface OpenInExternalEditorOptions {
  editor?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  warn?: (message: string) => void
}

/**
 * Convert a resolved entry path (which `resolveEntry()` normalizes with forward
 * slashes) back to platform-native separators before passing it to an external
 * editor executable.
 */
export function resolveEditorEntry(entry: string): string {
  return resolveNativePath(entry)
}

function formatEditorLaunchError(err: unknown): string {
  if (err instanceof NonZeroExitError) {
    const stderr = err.output?.stderr?.trim()
    return stderr
      ? `${err.message}\n  ${stderr}`
      : err.message
  }
  return err instanceof Error
    ? err.message
    : String(err)
}

function waitForEditorProcess(proc: Result, editor: string, entry: string): Promise<void> {
  const handle = proc.process
  if (!handle)
    return Promise.reject(new Error('Failed to start editor process'))

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let capturedBytes = 0
    let truncated = false
    const stderrChunks: Buffer[] = []

    const onStderrData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : chunk
      // Drain all stderr without destroying the stream (avoids EPIPE in noisy GUI editors)
      // while bounding in-memory error capture.
      if (capturedBytes < MAX_CAPTURED_STDERR_BYTES) {
        const remaining = MAX_CAPTURED_STDERR_BYTES - capturedBytes
        const slice = buf.length > remaining
          ? buf.subarray(0, remaining)
          : buf
        stderrChunks.push(slice)
        capturedBytes += slice.length
        if (buf.length > remaining)
          truncated = true
      }
      else {
        truncated = true
      }
    }

    let onError: (err: Error) => void
    let onClose: (code: number | null, signal: NodeJS.Signals | null) => void

    const cleanup = () => {
      handle.stderr?.off('data', onStderrData)
      handle.off('error', onError)
      handle.off('close', onClose)
    }

    onError = (err: Error) => {
      if (settled)
        return
      settled = true
      cleanup()
      reject(err)
    }

    onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled)
        return
      settled = true
      cleanup()
      if ((code !== 0 && code !== null) || signal !== null) {
        const captured = Buffer.concat(stderrChunks).toString('utf8').trim()
        const stderr = truncated
          ? `${captured}\n... (stderr truncated)`
          : captured
        reject(new NonZeroExitError(
          proc,
          { stdout: '', stderr, exitCode: code ?? undefined },
          editor,
          [entry],
        ))
        return
      }
      resolve()
    }

    handle.stderr?.on('data', onStderrData)
    handle.once('error', onError)
    handle.once('close', onClose)
  })
}

function shouldPersistEditorProcess(
  editor: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!isWindows)
    return true
  // On Windows, detaching `cmd.exe` (.cmd/.bat/missing commands) drops grandchild
  // stderr pipes and slows wrapper startup; direct native .exe targets need
  // `persist: true` so closing Slidev's console/job object does not kill them.
  return normalizeSpawnCommand(editor, [], { cwd, env }).options.windowsVerbatimArguments !== true
}

/**
 * Launch the configured external editor for `entry` cross-platform using
 * `tinyexec`, resolving Windows `.cmd`/`.bat` shims via `PATHEXT` without
 * mutating `PATH` or invoking a shell string. Never throws or rejects; reports
 * launch failures through `warn` and resolves to `false`.
 */
export async function openInExternalEditor(
  entry: string,
  options: OpenInExternalEditorOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env
  const configuredEditor = options.editor ?? env.EDITOR
  const editor = configuredEditor?.trim()
    ? configuredEditor
    : 'code'
  const warn = options.warn ?? ((message: string) => console.warn(yellow(message)))

  try {
    const proc = x(editor, [entry], {
      nodePath: false,
      persist: shouldPersistEditorProcess(editor, options.cwd, env),
      inheritEnv: options.env === undefined,
      nodeOptions: {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    })
    await waitForEditorProcess(proc, editor, entry)
    return true
  }
  catch (err) {
    const detail = formatEditorLaunchError(err)
    warn(`\n  Could not open "${entry}" in editor "${editor}": ${detail}\n`)
    return false
  }
}
