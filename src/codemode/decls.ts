/**
 * Generates compact TypeScript declarations for the code-mode `tools` object straight from the
 * registry's real input schemas, so they cannot drift from the tools themselves.
 */

type Schema = Record<string, unknown>

export interface DeclTool {
  readonly name: string
  readonly inputSchema: Record<string, unknown>
}

/** Tools that code mode must not expose to scripts (recursion). */
export const CODEMODE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['execute_code'])

/** Thin script-friendly wrappers; mapped onto real tools in CodeModeManager. Declared only when the target exists. */
const ALIAS_DECLS: ReadonlyArray<readonly [target: string, decl: string]> = [
  ['code_query', 'read_file(a:{path:string;start_line?:number;end_line?:number}):R'],
  ['code_query', 'search(a:{pattern:string;path?:string;glob?:string}):R'],
  ['code_query', 'outline(a:{path:string}):R'],
  ['code_patch', 'write_file(a:{path:string;content:string}):R'],
  ['code_patch', 'edit_file(a:{patch?:string;files?:{path:string;content:string}[]}):R'],
  [
    'exec',
    'run_command(a:{command:string;cwd?:string;shell?:string;wait_ms?:number;timeout_ms?:number;daemon?:boolean;stdin?:string;env?:string}):R',
  ],
  [
    'exec',
    'run_checks(a:{commands:string[];cwd?:string;shell?:string;compact?:boolean;timeout_s?:number}):R',
  ],
]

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
  for (const [target, decl] of ALIAS_DECLS) {
    if (names.has(target) && want(decl.slice(0, decl.indexOf('(')))) lines.push(decl)
  }
  return `type R=Promise<{ok:boolean;text:string;data:any;error?:{code:string;message:string;hint?:string}}>\ndeclare const tools:{\n${lines.map((l) => `${l};`).join('\n')}\n}\ndeclare function sleep(ms:number):Promise<void>`
}
