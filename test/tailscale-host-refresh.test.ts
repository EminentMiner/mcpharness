import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

process.env.MCPH_DISABLE_TOAST = '1'

import { HarnessDb } from '../src/db/db.ts'
import { AdminHandler } from '../src/http/admin.ts'
import { ArtifactStore } from '../src/http/artifacts.ts'
import { McpHandler } from '../src/http/mcp.ts'
import { OAuthService } from '../src/http/oauth.ts'
import { HttpHarnessServer } from '../src/http/server.ts'
import { JobManager } from '../src/jobs/jobs.ts'
import { PolicyGate } from '../src/policy/gate.ts'
import { ToolRegistry } from '../src/tools/registry.ts'

type ServerOpts = ConstructorParameters<typeof HttpHarnessServer>[0]

async function startStack(
  serverOpts: Partial<Pick<ServerOpts, 'refreshTailscaleHostname' | 'tsRefreshCooldownMs'>> = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mcph-ts-refresh-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  const db = new HarnessDb(join(dataDir, 'harness.db'))
  const config: ServerOpts['config'] = {
    roots: [join(dataDir, 'workspace')],
    publicPort: 0,
    adminPort: 0,
    tailnetServePort: 8443,
    policyMode: 'turbo',
    dataDir,
    browserAllowedLocalPorts: [3000],
    staticClients: [],
    allowNoTailscale: false,
    tailscaleHostname: undefined,
    holdMs: 2000,
    enableCodeMode: false,
  }
  const jobs = new JobManager({ dataDir })
  const artifactStore = new ArtifactStore({ db, config })
  const gate = new PolicyGate({ db, config })
  const registry = new ToolRegistry({ db, config, jobs, gate, extraTools: [] })
  const oauth = new OAuthService({
    db,
    config,
    getPublicBaseUrl: (req) => `http://${req.headers.host ?? '127.0.0.1'}`,
  })
  const mcpHandler = new McpHandler({ db, config, oauth, registry, skills: [], artifactStore })
  const adminHandler = new AdminHandler({ db, adminPort: 0, gate, oauth, jobs })
  const server = new HttpHarnessServer({
    config,
    oauth,
    mcpHandler,
    adminHandler,
    artifactStore,
    ...serverOpts,
  })
  const { publicPort } = await server.start()
  const close = async () => {
    oauth.close()
    await server.close()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
  return { artifactStore, publicPort, close }
}

function rawRequest(port: number, raw: string): Promise<string> {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1')
    let out = ''
    sock.on('connect', () => sock.write(raw))
    sock.on('data', (d) => {
      out += d.toString('latin1')
      if (out.includes('\r\n')) sock.destroy()
    })
    sock.on('close', () => resolve(out.split('\r\n')[0] ?? ''))
    sock.on('error', () => resolve(out.split('\r\n')[0] ?? ''))
  })
}

describe('tailscale hostname lazy refresh', () => {
  it('lazily refreshes tailscaleHostname on *.ts.net Host with cooldown and exact matching', async () => {
    let calls = 0
    let nextHost: string | undefined
    const s = await startStack({
      tsRefreshCooldownMs: 100,
      refreshTailscaleHostname: async () => {
        calls++
        return nextHost
      },
    })
    try {
      const r1 = await rawRequest(
        s.publicPort,
        'GET /healthz HTTP/1.1\r\nHost: my-box.tailnet.ts.net\r\nConnection: close\r\n\r\n',
      )
      assert.match(r1, / 403 /, r1)
      assert.equal(calls, 1)

      const r2 = await rawRequest(
        s.publicPort,
        'GET /healthz HTTP/1.1\r\nHost: my-box.tailnet.ts.net\r\nConnection: close\r\n\r\n',
      )
      assert.match(r2, / 403 /, r2)
      assert.equal(calls, 1, 'second request within cooldown must not re-call stub')

      await new Promise((r) => setTimeout(r, 120))
      nextHost = 'MY-BOX.tailnet.ts.net.'

      const okLower = await rawRequest(
        s.publicPort,
        'GET /healthz HTTP/1.1\r\nHost: my-box.tailnet.ts.net\r\nConnection: close\r\n\r\n',
      )
      assert.match(okLower, / 200 /, okLower)
      assert.equal(calls, 2)

      const okUpperPort = await rawRequest(
        s.publicPort,
        'GET /healthz HTTP/1.1\r\nHost: MY-BOX.tailnet.ts.net:443\r\nConnection: close\r\n\r\n',
      )
      assert.match(okUpperPort, / 200 /, okUpperPort)
      assert.equal(s.artifactStore.getPublicBaseUrl(), 'https://my-box.tailnet.ts.net')

      const mcp = await rawRequest(
        s.publicPort,
        'POST /mcp HTTP/1.1\r\nHost: my-box.tailnet.ts.net\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
      )
      assert.match(mcp, / 401 /, mcp)

      const evil = await rawRequest(
        s.publicPort,
        'GET /healthz HTTP/1.1\r\nHost: evil.tailnet.ts.net\r\nConnection: close\r\n\r\n',
      )
      assert.match(evil, / 403 /, evil)
      assert.equal(calls, 2, 'unknown ts.net host must not re-call stub after detection')
    } finally {
      await s.close()
    }
  })

  it('async tailscaleHostname refresh triggered by first POST /mcp returns 401 not 403/500', async () => {
    const s = await startStack({
      refreshTailscaleHostname: async () => {
        await new Promise((r) => setTimeout(r, 20))
        return 'post-box.tailnet.ts.net'
      },
    })
    try {
      const mcp = await rawRequest(
        s.publicPort,
        'POST /mcp HTTP/1.1\r\nHost: post-box.tailnet.ts.net\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
      )
      assert.match(mcp, / 401 /, mcp)
    } finally {
      await s.close()
    }
  })
})
