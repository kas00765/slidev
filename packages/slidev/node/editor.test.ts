import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openInExternalEditor, resolveEditorEntry } from './editor'
import { resolveEntry } from './resolver'

interface LoggedInvocation {
  args: string[]
  cwd: string
  pathVar: string
  pid: number
}

const isWindows = process.platform === 'win32'

function findWindowsCsc(): string | undefined {
  if (!isWindows)
    return undefined
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows'
  const archDirs = ['Framework64', 'Framework']
  for (const archDir of archDirs) {
    const baseDir = join(windir, 'Microsoft.NET', archDir)
    if (!existsSync(baseDir))
      continue
    const versions = readdirSync(baseDir)
      .filter(name => /^v4\./i.test(name))
      .sort()
      .reverse()
    for (const ver of versions) {
      const candidate = join(baseDir, ver, 'csc.exe')
      if (existsSync(candidate))
        return candidate
    }
  }
  return undefined
}

const windowsCscPath = findWindowsCsc()

function withPath(
  baseEnv: NodeJS.ProcessEnv,
  prependedDirs: string[],
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
  const existingPath = env[pathKey] ?? ''
  env[pathKey] = [...prependedDirs, existingPath].filter(Boolean).join(delimiter)
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined)
      delete env[key]
    else
      env[key] = value
  }
  return env
}

function readLogs(logFile: string): LoggedInvocation[] {
  if (!existsSync(logFile))
    return []
  return readFileSync(logFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line) as LoggedInvocation)
}

/**
 * Write a Windows batch wrapper whose file content stays pure 7-bit ASCII
 * (safe even when %TEMP% or the user profile contains non-ASCII Unicode) by
 * resolving siblings via `%~dp0` and looking up dynamic values from the
 * environment rather than embedding temp paths into the batch source.
 */
function writePortableCmdWrapper(
  filePath: string,
  targetName: string,
  options: {
    useNodeRunner?: boolean
    exitCode?: number
    stderrMessage?: string
  } = {},
) {
  const lines = ['@echo off']
  if (options.useNodeRunner)
    lines.push(`"%SLIDEV_TEST_NODE%" "%~dp0${targetName}" %*`)
  else
    lines.push(`"%~dp0${targetName}" %*`)
  if (options.stderrMessage)
    lines.push(`echo ${options.stderrMessage} 1>&2`)
  if (options.exitCode !== undefined)
    lines.push(`exit /b ${options.exitCode}`)
  else
    lines.push('exit /b %ERRORLEVEL%')
  writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'ascii')
}

function writePosixScript(
  filePath: string,
  loggerName: string,
  exitCode = 0,
  stderrMessage?: string,
) {
  const lines = [
    '#!/bin/sh',
    'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `"$SLIDEV_TEST_NODE" "$SCRIPT_DIR/${loggerName}" "$@"`,
  ]
  if (stderrMessage)
    lines.push(`echo "${stderrMessage}" >&2`)
  lines.push(`exit ${exitCode}`)
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  chmodSync(filePath, 0o755)
}

describe('resolveEditorEntry', () => {
  it('converts a resolved path to platform-native separators', () => {
    const resolved = resolveEditorEntry('/tmp/slidev/slides.md')
    expect(resolved).toBe(resolve('/tmp/slidev/slides.md'))
  })

  it('preserves spaces and Unicode characters in presentation filenames', () => {
    const input = '/tmp/my slides/幻灯片 — プレゼン (final).md'
    const resolved = resolveEditorEntry(input)
    expect(resolved).toBe(resolve(input))
  })

  it('resolves omitted .md extensions via resolveEntry() and restores native separators', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slidev-resolve-entry-')))
    const originalCwd = process.cwd()
    try {
      const deckPath = join(dir, 'slides.md')
      writeFileSync(deckPath, '# Hello Slidev\n', 'utf8')
      process.chdir(dir)

      const normalized = await resolveEntry('slides')
      expect(normalized.endsWith('/slides.md')).toBe(true)

      const editorEntry = resolveEditorEntry(normalized)
      expect(editorEntry).toBe(resolve(dir, 'slides.md'))
      expect(existsSync(editorEntry)).toBe(true)
    }
    finally {
      process.chdir(originalCwd)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openInExternalEditor', () => {
  let tempRoot: string
  let workDir: string
  let fakeCodeBinDir: string
  let cmdOnlyDir: string
  let spacesParensDir: string
  let exeOnlyDir: string
  let noisyDir: string
  let mockCmdPath: string
  let mockBatPath: string
  let mockSpacesCmdPath: string
  let failingEditorPath: string
  let noisyEditorPath: string
  let nativeExePath: string | undefined
  let nativeSpacesExePath: string | undefined
  let logSeq = 0

  const loggerScriptSource = [
    'import { appendFileSync } from "node:fs"',
    'import process from "node:process"',
    'const log = process.env.SLIDEV_TEST_EDITOR_LOG',
    'if (log) {',
    '  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === "path") ?? "PATH"',
    '  appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pathVar: process.env[pathKey] ?? "", pid: process.pid }) + "\\n", "utf8")',
    '}',
    '',
  ].join('\n')

  function nextLogFile(): string {
    return join(tempRoot, `invocation-${++logSeq}.jsonl`)
  }

  beforeAll(() => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'slidev-editor-test-')))
    workDir = join(tempRoot, 'deck workspace')
    mkdirSync(workDir, { recursive: true })

    fakeCodeBinDir = join(tempRoot, 'fake-vscode-bin')
    cmdOnlyDir = join(tempRoot, 'cmd-only')
    spacesParensDir = join(tempRoot, 'Program Files (x86)')
    exeOnlyDir = join(tempRoot, 'exe-only')
    noisyDir = join(tempRoot, 'noisy-editor')

    for (const dir of [
      fakeCodeBinDir,
      cmdOnlyDir,
      spacesParensDir,
      exeOnlyDir,
      noisyDir,
    ]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'local-logger.mjs'), loggerScriptSource, 'utf8')
    }

    writeFileSync(
      join(noisyDir, 'noisy.mjs'),
      [
        'import process from "node:process"',
        'const chunk = "E".repeat(4096) + "\\n"',
        'for (let i = 0; i < 20; i++) {',
        '  process.stdout.write(chunk)',
        '  process.stderr.write(chunk)',
        '}',
        'process.exitCode = 2',
      ].join('\n'),
      'utf8',
    )

    if (isWindows) {
      let useNodeRunner = true
      if (windowsCscPath) {
        const csFile = join(tempRoot, 'MockEditor.cs')
        writeFileSync(csFile, [
          'using System;',
          'using System.Diagnostics;',
          'using System.IO;',
          'using System.Text;',
          'using System.Threading;',
          'public class MockEditor {',
          '  private static string EscapeJson(string s) {',
          '    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");',
          '  }',
          '  public static int Main(string[] args) {',
          '    string log = Environment.GetEnvironmentVariable("SLIDEV_TEST_EDITOR_LOG");',
          '    if (!string.IsNullOrEmpty(log)) {',
          '      var parts = new string[args.Length];',
          '      for (int i = 0; i < args.Length; i++) parts[i] = "\\"" + EscapeJson(args[i]) + "\\"";',
          '      string pathVar = Environment.GetEnvironmentVariable("PATH") ?? "";',
          '      string line = "{\\"args\\":[" + string.Join(",", parts) + "],\\"cwd\\":\\"" + EscapeJson(Environment.CurrentDirectory) + "\\",\\"pathVar\\":\\"" + EscapeJson(pathVar) + "\\",\\"pid\\":" + Process.GetCurrentProcess().Id + "}\\n";',
          '      File.AppendAllText(log, line, new UTF8Encoding(false));',
          '    }',
          '    string sleepMsRaw = Environment.GetEnvironmentVariable("SLIDEV_TEST_SLEEP_MS");',
          '    int sleepMs;',
          '    if (int.TryParse(sleepMsRaw, out sleepMs) && sleepMs > 0)',
          '      Thread.Sleep(sleepMs);',
          '    string doneLog = Environment.GetEnvironmentVariable("SLIDEV_TEST_DONE_LOG");',
          '    if (!string.IsNullOrEmpty(doneLog))',
          '      File.WriteAllText(doneLog, Process.GetCurrentProcess().Id.ToString(), new UTF8Encoding(false));',
          '    return 0;',
          '  }',
          '}',
          '',
        ].join('\n'), 'utf8')
        nativeExePath = join(exeOnlyDir, 'mock-editor.exe')
        execFileSync(windowsCscPath, ['/nologo', `/out:${nativeExePath}`, csFile])
        nativeSpacesExePath = join(spacesParensDir, 'my editor.exe')
        copyFileSync(nativeExePath, nativeSpacesExePath)

        for (const dir of [fakeCodeBinDir, cmdOnlyDir, spacesParensDir])
          copyFileSync(nativeExePath, join(dir, 'local-logger.exe'))
        useNodeRunner = false
      }

      const runnerName = useNodeRunner ? 'local-logger.mjs' : 'local-logger.exe'
      // Mimic VS Code's Windows bin directory: extensionless POSIX `code` + `code.cmd`
      writeFileSync(join(fakeCodeBinDir, 'code'), '#!/bin/sh\nexit 99\n', 'ascii')
      writePortableCmdWrapper(join(fakeCodeBinDir, 'code.cmd'), runnerName, { useNodeRunner })

      mockCmdPath = join(cmdOnlyDir, 'editor-wrapper.cmd')
      mockBatPath = join(cmdOnlyDir, 'editor-wrapper.bat')
      mockSpacesCmdPath = join(spacesParensDir, 'my editor.cmd')
      failingEditorPath = join(cmdOnlyDir, 'failing-editor.cmd')
      noisyEditorPath = join(noisyDir, 'noisy-editor.cmd')

      writePortableCmdWrapper(mockCmdPath, runnerName, { useNodeRunner })
      writePortableCmdWrapper(mockBatPath, runnerName, { useNodeRunner })
      writePortableCmdWrapper(mockSpacesCmdPath, runnerName, { useNodeRunner })
      writePortableCmdWrapper(failingEditorPath, runnerName, {
        useNodeRunner,
        exitCode: 2,
        stderrMessage: 'simulated editor failure',
      })
      writePortableCmdWrapper(noisyEditorPath, 'noisy.mjs', { useNodeRunner: true })
    }
    else {
      writePosixScript(join(fakeCodeBinDir, 'code'), 'local-logger.mjs')
      mockCmdPath = join(cmdOnlyDir, 'editor-wrapper')
      writePosixScript(mockCmdPath, 'local-logger.mjs')
      mockBatPath = mockCmdPath
      mockSpacesCmdPath = join(spacesParensDir, 'my editor')
      writePosixScript(mockSpacesCmdPath, 'local-logger.mjs')
      failingEditorPath = join(cmdOnlyDir, 'failing-editor')
      writePosixScript(failingEditorPath, 'local-logger.mjs', 2, 'simulated editor failure')
      noisyEditorPath = join(noisyDir, 'noisy-editor')
      writePosixScript(noisyEditorPath, 'noisy.mjs', 2)
    }
  }, 20000)

  afterAll(() => {
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    }
    catch {
      // Ignore transient Windows file lock on cleanup
    }
  })

  it('uses the default "code" editor when EDITOR is unset or empty and preserves PATH', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    const envUnset = withPath(process.env, [fakeCodeBinDir], {
      EDITOR: undefined,
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })
    const envEmpty = withPath(process.env, [fakeCodeBinDir], {
      EDITOR: '   ',
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })
    const expectedPath = envUnset[Object.keys(envUnset).find(k => k.toLowerCase() === 'path')!]

    const warnings: string[] = []
    expect(await openInExternalEditor(target, {
      cwd: workDir,
      env: envUnset,
      warn: msg => warnings.push(msg),
    })).toBe(true)
    expect(await openInExternalEditor(target, {
      cwd: workDir,
      env: envEmpty,
      warn: msg => warnings.push(msg),
    })).toBe(true)

    expect(warnings).toEqual([])
    const logs = readLogs(logFile)
    expect(logs).toHaveLength(2)
    expect(logs[0].args).toEqual([target])
    expect(logs[0].cwd).toBe(workDir)
    expect(logs[0].pathVar).toBe(expectedPath)
    expect(logs[1].args).toEqual([target])
  })

  it('uses inherited process.env (EDITOR, PATH) and process.cwd() when custom options are omitted', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    writeFileSync(target, '# Production Env Deck\n', 'utf8')

    const originalCwd = process.cwd()
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
    const hadPath = Object.hasOwn(process.env, pathKey)
    const originalPath = process.env[pathKey]
    const hadEditor = Object.hasOwn(process.env, 'EDITOR')
    const originalEditor = process.env.EDITOR
    const hadLog = Object.hasOwn(process.env, 'SLIDEV_TEST_EDITOR_LOG')
    const originalLog = process.env.SLIDEV_TEST_EDITOR_LOG
    const hadNode = Object.hasOwn(process.env, 'SLIDEV_TEST_NODE')
    const originalNode = process.env.SLIDEV_TEST_NODE

    try {
      process.chdir(workDir)
      process.env[pathKey] = [fakeCodeBinDir, originalPath].filter(Boolean).join(delimiter)
      process.env.SLIDEV_TEST_EDITOR_LOG = logFile
      process.env.SLIDEV_TEST_NODE = process.execPath

      // 1) EDITOR unset -> falls back to 'code'
      delete process.env.EDITOR
      expect(await openInExternalEditor(target)).toBe(true)

      // 2) EDITOR explicitly set in process.env
      process.env.EDITOR = mockSpacesCmdPath
      expect(await openInExternalEditor(target)).toBe(true)

      const logs = readLogs(logFile)
      expect(logs).toHaveLength(2)
      expect(logs[0].args).toEqual([target])
      expect(logs[0].cwd).toBe(workDir)
      expect(logs[0].pathVar).toBe(process.env[pathKey])
      expect(logs[1].args).toEqual([target])
      expect(logs[1].cwd).toBe(workDir)
    }
    finally {
      process.chdir(originalCwd)
      if (hadPath)
        process.env[pathKey] = originalPath
      else
        delete process.env[pathKey]
      if (hadEditor)
        process.env.EDITOR = originalEditor
      else
        delete process.env.EDITOR
      if (hadLog)
        process.env.SLIDEV_TEST_EDITOR_LOG = originalLog
      else
        delete process.env.SLIDEV_TEST_EDITOR_LOG
      if (hadNode)
        process.env.SLIDEV_TEST_NODE = originalNode
      else
        delete process.env.SLIDEV_TEST_NODE
    }
  })

  it.runIf(isWindows)('resolves bare "code" to code.cmd via PATHEXT even when extensionless "code" exists', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [fakeCodeBinDir], {
      EDITOR: 'code',
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })

    const ok = await openInExternalEditor(target, { cwd: workDir, env })

    expect(ok).toBe(true)
    const logs = readLogs(logFile)
    expect(logs).toHaveLength(1)
    expect(logs[0].args).toEqual([target])
  })

  it.runIf(isWindows)('executes explicit .cmd and .bat wrappers via basename and full path', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [cmdOnlyDir], {
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })

    expect(await openInExternalEditor(target, { editor: 'editor-wrapper.cmd', cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: mockCmdPath, cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: 'editor-wrapper.bat', cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: mockBatPath, cwd: workDir, env })).toBe(true)

    const logs = readLogs(logFile)
    expect(logs).toHaveLength(4)
    expect(logs.every(entry => entry.args.length === 1 && entry.args[0] === target)).toBe(true)
  })

  it('executes a direct native executable (Node) without requiring compiler tooling', { timeout: 20000 }, async () => {
    const jsCompatibleDeck = join(workDir, 'native-exec-check.md')
    writeFileSync(jsCompatibleDeck, '// slidev native executable probe\n', 'utf8')
    const warnings: string[] = []

    const ok = await openInExternalEditor(jsCompatibleDeck, {
      editor: process.execPath,
      cwd: workDir,
      warn: msg => warnings.push(msg),
    })

    expect(ok).toBe(true)
    expect(warnings).toEqual([])
  })

  it.runIf(isWindows && Boolean(windowsCscPath))('executes compiled native .exe editors directly and with spaces/parentheses and Unicode', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, '幻灯片 — slides with spaces.md')
    writeFileSync(target, '# Native Exe Deck\n', 'utf8')
    const env = withPath(process.env, [exeOnlyDir], {
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })

    expect(await openInExternalEditor(target, { editor: 'mock-editor.exe', cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: 'mock-editor', cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: nativeExePath, cwd: workDir, env })).toBe(true)
    expect(await openInExternalEditor(target, { editor: nativeSpacesExePath, cwd: workDir, env })).toBe(true)

    const logs = readLogs(logFile)
    expect(logs).toHaveLength(4)
    expect(logs.every(entry => entry.args.length === 1 && entry.args[0] === target)).toBe(true)
  })

  it('opens actual presentation files on disk containing spaces, Unicode, parentheses, percent signs, and exclamation marks without env or delayed expansion', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const validDiskName = '幻灯片 — プレゼン %SLIDEV_TEST_SECRET% !SLIDEV_TEST_SECRET! (1) & ^ ; ,.md'
    const target = join(workDir, validDiskName)
    writeFileSync(target, '# Special Filename Deck\n', 'utf8')
    expect(existsSync(target)).toBe(true)

    const env = withPath(process.env, [], {
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
      SLIDEV_TEST_SECRET: 'EXPANDED_SECRET',
    })

    const ok = await openInExternalEditor(target, {
      editor: mockSpacesCmdPath,
      cwd: workDir,
      env,
    })

    expect(ok).toBe(true)
    const logs = readLogs(logFile)
    expect(logs).toHaveLength(1)
    expect(logs[0].args).toEqual([target])
    expect(existsSync(logs[0].args[0])).toBe(true)
    expect(logs[0].args[0]).toContain('%SLIDEV_TEST_SECRET%')
    expect(logs[0].args[0]).toContain('!SLIDEV_TEST_SECRET!')
    expect(logs[0].args[0]).not.toContain('EXPANDED_SECRET')
  })

  it('preserves arbitrary subprocess metacharacter arguments literally without executing shell redirection', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const markerFile = join(tempRoot, `redirection-marker-${logSeq}.txt`)
    rmSync(markerFile, { force: true })
    const literalSubprocessArg = `fake-arg %SLIDEV_TEST_SECRET% !SLIDEV_TEST_SECRET! | "quoted" & echo pwned > "${markerFile}"`
    const env = withPath(process.env, [], {
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
      SLIDEV_TEST_SECRET: 'EXPANDED_SECRET',
    })

    const ok = await openInExternalEditor(literalSubprocessArg, {
      editor: mockSpacesCmdPath,
      cwd: workDir,
      env,
    })

    expect(ok).toBe(true)
    expect(existsSync(markerFile)).toBe(false)
    const logs = readLogs(logFile)
    expect(logs).toHaveLength(1)
    expect(logs[0].args).toEqual([literalSubprocessArg])
  })

  it('reports meaningful warnings without throwing or crashing on missing executables', { timeout: 20000 }, async () => {
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [], {
      EDITOR: 'definitely-missing-slidev-editor-binary',
    })
    const warnings: string[] = []

    const ok = await openInExternalEditor(target, {
      cwd: workDir,
      env,
      warn: msg => warnings.push(msg),
    })

    expect(ok).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('definitely-missing-slidev-editor-binary')
    expect(warnings[0]).toContain(target)
  })

  it('handles non-zero editor exit codes gracefully and preserves stderr details', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [], {
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })
    const warnings: string[] = []

    const ok = await openInExternalEditor(target, {
      editor: failingEditorPath,
      cwd: workDir,
      env,
      warn: msg => warnings.push(msg),
    })

    expect(ok).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('simulated editor failure')
    expect(readLogs(logFile)).toHaveLength(1)
  })

  it('drains noisy stdout and caps captured stderr when an editor fails after heavy output', { timeout: 20000 }, async () => {
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [], {
      SLIDEV_TEST_NODE: process.execPath,
    })
    const warnings: string[] = []

    const ok = await openInExternalEditor(target, {
      editor: noisyEditorPath,
      cwd: workDir,
      env,
      warn: msg => warnings.push(msg),
    })

    expect(ok).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('... (stderr truncated)')
    expect(warnings[0].length).toBeLessThan(20 * 1024)
  })

  it('remains non-blocking across concurrent launches, missing-editor failures, and distinct invocation logs', { timeout: 20000 }, async () => {
    const logA = nextLogFile()
    const logB = nextLogFile()
    const target = join(workDir, 'slides.md')
    const baseEnv = withPath(process.env, [fakeCodeBinDir], {
      SLIDEV_TEST_NODE: process.execPath,
    })
    const warnings: string[] = []

    const failed = await openInExternalEditor(target, {
      editor: 'definitely-missing-slidev-editor-binary',
      cwd: workDir,
      env: baseEnv,
      warn: msg => warnings.push(msg),
    })
    expect(failed).toBe(false)

    const [first, second] = await Promise.all([
      openInExternalEditor(target, {
        editor: mockCmdPath,
        cwd: workDir,
        env: { ...baseEnv, SLIDEV_TEST_EDITOR_LOG: logA },
        warn: msg => warnings.push(msg),
      }),
      openInExternalEditor(target, {
        editor: 'code',
        cwd: workDir,
        env: { ...baseEnv, SLIDEV_TEST_EDITOR_LOG: logB },
        warn: msg => warnings.push(msg),
      }),
    ])

    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(readLogs(logA)).toHaveLength(1)
    expect(readLogs(logB)).toHaveLength(1)
  })

  it('does not terminate a persisted editor child when the launching host process exits', { timeout: 25000 }, async () => {
    const id = ++logSeq
    const hostScript = join(tempRoot, `persist-host-${id}.mjs`)
    const childScript = join(tempRoot, `persist-child-${id}.mjs`)
    const startedFile = join(tempRoot, `persist-started-${id}.txt`)
    const finishedFile = join(tempRoot, `persist-finished-${id}.txt`)
    const target = join(workDir, 'slides.md')

    let editorCommand: string
    if (isWindows && nativeExePath) {
      // Direct native .exe without `persist: true` is killed by Node/libuv's job object on host exit.
      editorCommand = nativeExePath
    }
    else {
      writeFileSync(
        childScript,
        [
          'import { writeFileSync } from "node:fs"',
          'import process from "node:process"',
          `writeFileSync(${JSON.stringify(startedFile)}, String(process.pid), "utf8")`,
          'setTimeout(() => {',
          `  writeFileSync(${JSON.stringify(finishedFile)}, String(process.pid), "utf8")`,
          '  process.exit(0)',
          '}, 2000)',
        ].join('\n'),
        'utf8',
      )
      if (isWindows) {
        const cmdShim = join(tempRoot, `persist-shim-${id}.cmd`)
        writePortableCmdWrapper(cmdShim, `persist-child-${id}.mjs`, { useNodeRunner: true })
        editorCommand = cmdShim
      }
      else {
        editorCommand = join(tempRoot, `persist-shim-${id}.sh`)
        writeFileSync(
          editorCommand,
          [
            '#!/bin/sh',
            'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
            `exec "$SLIDEV_TEST_NODE" "$SCRIPT_DIR/persist-child-${id}.mjs" "$@"`,
          ].join('\n'),
          'utf8',
        )
        chmodSync(editorCommand, 0o755)
      }
    }

    const editorModuleUrl = new URL('./editor.ts', import.meta.url).href
    writeFileSync(
      hostScript,
      [
        'import { existsSync } from "node:fs"',
        'import process from "node:process"',
        `import { openInExternalEditor } from ${JSON.stringify(editorModuleUrl)}`,
        `const launch = openInExternalEditor(${JSON.stringify(target)}, {`,
        `  editor: ${JSON.stringify(editorCommand)},`,
        `  cwd: ${JSON.stringify(workDir)},`,
        '  env: {',
        '    ...process.env,',
        `    SLIDEV_TEST_NODE: ${JSON.stringify(process.execPath)},`,
        `    SLIDEV_TEST_EDITOR_LOG: ${JSON.stringify(startedFile)},`,
        '    SLIDEV_TEST_SLEEP_MS: "2000",',
        `    SLIDEV_TEST_DONE_LOG: ${JSON.stringify(finishedFile)},`,
        '  },',
        '})',
        'void launch.then((ok) => {',
        '  if (!ok)',
        '    process.exit(1)',
        '})',
        'const startWait = Date.now()',
        'const poll = setInterval(() => {',
        `  if (existsSync(${JSON.stringify(startedFile)})) {`,
        '    clearInterval(poll)',
        '    process.exit(0)',
        '  }',
        '  if (Date.now() - startWait > 10000) {',
        '    clearInterval(poll)',
        '    process.exit(2)',
        '  }',
        '}, 25)',
      ].join('\n'),
      'utf8',
    )

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const host = spawn(process.execPath, [hostScript], {
        cwd: workDir,
        stdio: 'ignore',
      })
      host.once('error', rejectPromise)
      host.once('close', (code) => {
        if (code === 0)
          resolvePromise()
        else
          rejectPromise(new Error(`Host exited with code ${code}`))
      })
    })

    const deadline = Date.now() + 8000
    while (!existsSync(finishedFile) && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 100))

    expect(existsSync(startedFile)).toBe(true)
    expect(existsSync(finishedFile)).toBe(true)
  })

  it('does not interpret EDITOR as a shell command string with embedded flags', { timeout: 20000 }, async () => {
    const logFile = nextLogFile()
    const target = join(workDir, 'slides.md')
    const env = withPath(process.env, [cmdOnlyDir], {
      SLIDEV_TEST_NODE: process.execPath,
      SLIDEV_TEST_EDITOR_LOG: logFile,
    })
    const warnings: string[] = []

    const ok = await openInExternalEditor(target, {
      editor: 'editor-wrapper.cmd --wait',
      cwd: workDir,
      env,
      warn: msg => warnings.push(msg),
    })

    expect(ok).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(readLogs(logFile)).toHaveLength(0)
  })
})
