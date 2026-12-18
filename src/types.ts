/**
 * Shared TypeScript contracts across mcph subsystems.
 */

export type PolicyMode = 'turbo' | 'strict'

export type ToolProfile = 'full' | 'coding' | 'web'

export type OutputCompactionMode = 'off' | 'on'

export const POLICY_BYPASS_FEATURES = [
  'ssh_keys',
  'secret_files',
  'service_control',
  'os_tampering',
  'git_destructive',
  'git_config',
  'recursive_delete',
  'disk_wipe',
  'remote_pipe',
  'encoded_command',
  'bulk_delete',
  'clipboard_read',
  'elevated_exec',
  'secret_masking',
] as const

export type PolicyBypassFeature = (typeof POLICY_BYPASS_FEATURES)[number]

export type RiskTier = 'T0' | 'T1' | 'T2' | 'T3'

export type PolicyAction = 'allow' | 'ask' | 'deny'

export interface StaticClientConfig {
  readonly clientId: string
  readonly clientName: string
  readonly redirectUris: readonly string[]
  readonly authMethod: 'none' | 'client_secret_post' | 'client_secret_basic'
  readonly secretHashHex?: string
}

export interface McphConfig {
  readonly roots: readonly string[]
  readonly fullComputerAccess?: boolean
  readonly defaultCwd?: string
  readonly publicPort: number
  readonly adminPort: number
  readonly tailnetServePort: number
  policyMode: PolicyMode
  readonly dataDir: string
  readonly rgPath?: string
  readonly browserAllowedLocalPorts: readonly number[]
  readonly staticClients: readonly StaticClientConfig[]
  readonly allowNoTailscale: boolean
  readonly devHost?: string
  tailscaleHostname?: string
  readonly skillDirs?: readonly string[]
  readonly holdMs: number
  readonly approvalTimeoutMs?: number
  enableCodeMode: boolean
  toolProfile?: ToolProfile
  enabledTools?: readonly string[]
  disabledTools?: readonly string[]
  outputCompaction?: OutputCompactionMode
  driftNudges?: boolean
  /** Keep the PC from sleeping while a model is working (released after 10 idle minutes). */
  readonly keepAwake?: boolean
  paused?: boolean
  readonly policyBypass?: readonly PolicyBypassFeature[]
  readonly configPath?: string
}

export interface ToolAnnotations {
  readonly title: string
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export interface JsonSchemaProperty {
  readonly type: string
  readonly description?: string
  readonly enum?: readonly string[]
  readonly minimum?: number
  readonly maximum?: number
  readonly minItems?: number
  readonly maxItems?: number
  readonly maxLength?: number
  readonly items?: JsonSchemaObject | JsonSchemaScalar
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>
  readonly required?: readonly string[]
  readonly additionalProperties?: false
}

export interface JsonSchemaScalar {
  readonly type: 'string' | 'integer' | 'number' | 'boolean'
  readonly description?: string
  readonly enum?: readonly string[]
  readonly minimum?: number
  readonly maximum?: number
  readonly maxLength?: number
}

export interface JsonSchemaObject {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>
  readonly required?: readonly string[]
  readonly additionalProperties: false
}

export interface ToolDefinition {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: JsonSchemaObject
  readonly annotations: ToolAnnotations
  /** Client-specific descriptor hints, e.g. ChatGPT's `openai/fileParams`. */
  readonly _meta?: Readonly<Record<string, unknown>>
  readonly execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>
}

export interface ToolContext {
  readonly callId: string
  readonly sessionId: string
  readonly familyId: string
  readonly clientId?: string
  readonly cwd: string
  readonly setCwd: (nextCwd: string) => void
  readonly signal: AbortSignal
  /** Mcp-Session-Id of the transport that carried this call (a chat may span several). */
  readonly transportId?: string
  /** Likely several chats in this project right now (overlapping calls from different transports). */
  readonly sharedWorkspace?: boolean
  /** Canonical project folder this call was resolved to; undefined = family-level session. */
  readonly workspace?: string
  /** Projects currently active on this account (newest first). */
  readonly activeWorkspaces?: () => ReadonlyArray<ActiveWorkspaceInfo>
  /** Re-resolves the session/cwd for an inner call (code mode); prefer = fallback project. */
  readonly resolveScope?: (
    tool: string,
    args: Record<string, unknown>,
    prefer?: string,
  ) => Promise<ToolScope>
  readonly progress?: (progress: number, total?: number, message?: string) => void
}

export interface ActiveWorkspaceInfo {
  readonly path: string
  readonly lastUsedAt: number
  readonly focus?: string
}

export interface ToolScope {
  readonly sessionId: string
  readonly cwd: string
  readonly workspace?: string
  readonly setCwd: (nextCwd: string) => void
}

export type McpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: 'image/jpeg' | 'image/png'; readonly data: string }

export interface ToolResult {
  readonly content: readonly McpContentBlock[]
  readonly structuredContent?: Record<string, unknown>
  readonly isError?: boolean
}

export interface PolicyDecision {
  readonly tier: RiskTier
  readonly action: PolicyAction
  readonly reason: string
}

export interface JobView {
  readonly jobId: string
  readonly sessionId: string
  readonly shell: 'powershell' | 'cmd' | 'bash'
  readonly commandPreview: string
  readonly cwd: string
  readonly status: 'running' | 'exited' | 'killed' | 'timeout' | 'lost'
  readonly exitCode: number | null
  readonly startedAt: number
  readonly endedAt: number | null
  readonly totalBytes: number
  readonly modelCursor: number
}

export interface DesktopMonitorInfo {
  readonly index: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly dpi: number
  readonly primary: boolean
}

export interface DesktopElementMark {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly patterns: readonly string[]
  /** Current text of the control, when it exposes one (password fields are hidden). */
  readonly value?: string
  /** checked/unchecked, selected, expanded/collapsed, disabled. */
  readonly state?: readonly string[]
}

export interface DesktopFrame {
  readonly shotId: string
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly originX: number
  readonly originY: number
  readonly monitor: number
  readonly windowTitle: string
  readonly hwnd: string
  readonly elements: readonly DesktopElementMark[]
  readonly jpegBytes?: Buffer
}
