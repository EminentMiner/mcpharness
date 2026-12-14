/**
 * Generates compact TypeScript declarations for the code-mode `tools` object straight from the
 * registry's real input schemas, so they cannot drift from the tools themselves.
 */

import { HarnessError } from '../errors.ts'

type Schema = Record<string, unknown>

export interface DeclTool {
  readonly name: string
  readonly inputSchema: Record<string, unknown>
}

export interface CodeModeAlias {
  readonly name: string
  readonly target: string
  readonly decl: string
  readonly mapArgs: (args: Record<string, unknown>) => Record<string, unknown>
}

/** Tools that code mode must not expose to scripts (recursion). */
export const CODEMODE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['execute_code'])

/** Single source of truth for code-mode aliases: drives both TypeScript declarations and RPC dispatch. */
export const CODEMODE_ALIASES: readonly CodeModeAlias[] = [
  {
    name: 'read_file',
    target: 'code_query',
    decl: 'read_file(a:{path:string;start_line?:number;end_line?:number}):R',
    mapArgs: (a) => ({
      ops: [
        {
          op: 'read',
          path: a.path,
          ...(a.start_line !== undefined ? { start_line: a.start_line } : {}),
          ...(a.end_line !== undefined ? { end_line: a.end_line } : {}),
        },
      ],
    }),
  },
  {
    name: 'search',
    target: 'code_query',
    decl: 'search(a:{pattern:string;path?:string;glob?:string}):R',
    mapArgs: (a) => ({
      ops: [
        {
          op: 'search',
          pattern: a.pattern,
          ...(a.path !== undefined ? { path: a.path } : {}),
          ...(a.glob !== undefined ? { glob: a.glob } : {}),
        },
      ],
    }),
  },
  {
    name: 'outline',
    target: 'code_query',
    decl: 'outline(a:{path:string}):R',
    mapArgs: (a) => ({ ops: [{ op: 'outline', path: a.path }] }),
  },
  {
    name: 'write_file',
    target: 'code_patch',
    decl: 'write_file(a:{path:string;content:string}):R',
    mapArgs: (a) => {
      if (typeof a.path !== 'string' || typeof a.content !== 'string') {
        throw new HarnessError('write_file requires string path and content', 'INVALID_ARGS')
      }
      return { files: [{ path: a.path, content: a.content }] }
    },
  },
  {
    name: 'edit_file',
    target: 'code_patch',
    decl: 'edit_file(a:{patch?:string;files?:{path:string;content:string}[]}):R',
    mapArgs: (a) => ({
      ...(a.patch !== undefined ? { patch: a.patch } : {}),
      ...(a.files !== undefined ? { files: a.files } : {}),
    }),
  },
  {
    name: 'run_command',
    target: 'exec',
    decl: 'run_command(a:{command:string;cwd?:string;shell?:string;wait_ms?:number;timeout_ms?:number;daemon?:boolean;stdin?:string;env?:string}):R',
    mapArgs: (a) => ({
      action: 'run',
      command: a.command,
      ...(a.cwd !== undefined ? { cwd: a.cwd } : {}),
      ...(a.shell !== undefined ? { shell: a.shell } : {}),
      ...(a.daemon === true ? { daemon: true } : {}),
      ...(a.keep_stdin !== undefined ? { keep_stdin: a.keep_stdin } : {}),
      ...(a.stdin !== undefined ? { stdin: a.stdin } : {}),
      ...(a.env !== undefined ? { env: a.env } : {}),
      ...(a.elevated !== undefined ? { elevated: a.elevated } : {}),
      ...(a.wait_ms !== undefined
        ? { wait_s: Math.max(0, Math.min(600, Number(a.wait_ms) / 1000)) }
        : {}),
      ...(a.timeout_ms !== undefined && a.daemon !== true
        ? { timeout_s: Math.max(1, Math.min(3600, Math.ceil(Number(a.timeout_ms) / 1000))) }
        : {}),
    }),
  },
  {
    name: 'run_checks',
    target: 'exec',
    decl: 'run_checks(a:{commands:string[];cwd?:string;shell?:string;compact?:boolean;timeout_s?:number}):R',
    mapArgs: (a) => {
      const timeoutS =
        a.timeout_s !== undefined
          ? Number(a.timeout_s)
          : a.timeout_ms !== undefined
            ? Math.ceil(Number(a.timeout_ms) / 1000)
            : undefined
      const waitS =
        a.wait_s !== undefined
          ? Number(a.wait_s)
          : a.wait_ms !== undefined
            ? Number(a.wait_ms) / 1000
            : undefined
      return {
        action: 'checks',
        commands: a.commands,
        ...(a.cwd !== undefined ? { cwd: a.cwd } : {}),
        ...(a.shell !== undefined ? { shell: a.shell } : {}),
        ...(a.compact !== undefined ? { compact: a.compact } : {}),
        ...(timeoutS !== undefined ? { timeout_s: timeoutS } : {}),
        ...(waitS !== undefined ? { wait_s: waitS } : {}),
      }
    },
  },
]

export const CODEMODE_ALIAS_MAP: ReadonlyMap<string, CodeModeAlias> = new Map(
  CODEMODE_ALIASES.map((a) => [a.name, a]),
)

const UI_DECL =
  '/** Desktop controls by visible name, read fresh on every call; throws if missing or ambiguous. click acts through accessibility unless mouse:true; wait also finds plain labels. */\ndeclare function ui(windowTitleOrHwnd:string):{click(name:string,o?:{role?:string;nth?:number;timeout_ms?:number;mouse?:boolean}):Promise<string>;set(name:string,value:string,o?:{role?:string;nth?:number;timeout_ms?:number}):Promise<string>;wait(name:string,o?:{role?:string;nth?:number;timeout_ms?:number}):Promise<El>;find(query?:string):Promise<El[]>}\ntype El={ref:string;role:string;name:string;value?:string;state?:string[]}'

const lit = (v: unknown): string =>
  typeof v === 'string' ? `'${v.replace(/'/g, "\\'")}'` : String(v)

function ts(s: unknown): string {
  if (!s || typeof s !== 'object') return 'any'
  const sc = s as Schema
  if (Array.isArray(sc.enum)) return sc.enum.map(lit).join('|')
  if ('const' in sc) return lit(sc.const)
  const alt = sc.oneOf ?? sc.anyOf
  if (Array.isArray(alt)) return alt.map(ts).join('|')
  const type = Array.isArray(sc.type) ? sc.type.filter((t) => t !== 'null')[0] : sc.type
  switch (type) {
    case 'string':
      return 'string'
    case 'integer':
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'array': {
      const inner = ts(sc.items)
      return /[|&]/.test(inner) ? `(${inner})[]` : `${inner}[]`
    }
    case 'object': {
      const props = sc.properties as Record<string, unknown> | undefined
      if (!props || Object.keys(props).length === 0) return 'Record<string,any>'
      const req = new Set(Array.isArray(sc.required) ? (sc.required as string[]) : [])
      const fields = Object.entries(props).map(
        ([k, v]) =>
          `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}${req.has(k) ? '' : '?'}:${ts(v)}`,
      )
      return `{${fields.join(';')}}`
    }
    default:
      return 'any'
  }
}

/**
 * Compact declarations for the callable tools (optionally filtered by name). Every call resolves to
 * `R` = {ok,text,data,error}; `data` is the tool's structured result.
 */
export function buildToolDeclarations(tools: Iterable<DeclTool>, only?: readonly string[]): string {
  const list = [...tools].filter((t) => !CODEMODE_EXCLUDED_TOOLS.has(t.name))
  const names = new Set(list.map((t) => t.name))
  const want = (n: string): boolean => !only || only.length === 0 || only.includes(n)
  const lines = list
    .filter((t) => want(t.name))
    .map((t) => {
      const schema = t.inputSchema as Schema
      const props = (schema.properties as Record<string, unknown> | undefined) ?? {}
      const anyRequired = Array.isArray(schema.required) && schema.required.length > 0
      const arg = Object.keys(props).length === 0 ? '' : `a${anyRequired ? '' : '?'}:${ts(schema)}`
      return `${t.name}(${arg}):R`
    })
  for (const alias of CODEMODE_ALIASES) {
    if (names.has(alias.target) && want(alias.name)) lines.push(alias.decl)
  }
  return `type R=Promise<{ok:boolean;text:string;data:any;error?:{code:string;message:string;hint?:string}}>\ndeclare const tools:{\n${lines.map((l) => `${l};`).join('\n')}\n}\ndeclare function sleep(ms:number):Promise<void>${names.has('desktop') && want('desktop') ? `\n${UI_DECL}` : ''}`
}
