// Test doubles for Slack. Records every API call; individual methods can be overridden.

export class FakeSlackApi {
  calls: { method: string; args: any }[] = []
  handlers: Record<string, (args: any) => any> = {}
  private n = 0

  async call(method: string, args: Record<string, unknown>): Promise<any> {
    this.calls.push({ method, args })
    const h = this.handlers[method]
    if (h) return h(args)
    if (method === 'chat.startStream' || method === 'chat.postMessage') return { ok: true, ts: `t${++this.n}` }
    return { ok: true }
  }

  methods(): string[] {
    return this.calls.map(c => c.method)
  }

  of(method: string) {
    return this.calls.filter(c => c.method === method).map(c => c.args)
  }
}

export function slackError(code: string) {
  return Object.assign(new Error(code), { data: { ok: false, error: code } })
}

const USERS: Record<string, any> = {
  UHOST: { id: 'UHOST', name: 'host', displayName: 'Hosty', realName: 'Host Person', isBot: false, deleted: false },
  UALICE: { id: 'UALICE', name: 'alice', displayName: 'Alice', realName: 'Alice A', isBot: false, deleted: false },
  UBOB: { id: 'UBOB', name: 'bob', displayName: 'Bob', realName: 'Bob B', isBot: false, deleted: false },
  UBOT: { id: 'UBOT', name: 'claude-mp', displayName: 'claude-mp', realName: '', isBot: true, deleted: false },
}

/** Enough of SlackClient for Share. */
export class FakeSlackClient extends FakeSlackApi {
  connected = false
  async whoami() {
    return { userId: 'UBOT', teamId: 'T1' }
  }
  async resolveChannel(ref: string) {
    const name = ref.replace('#', '')
    if (name === 'nope') return undefined
    return { id: name === 'other' ? 'C2' : 'C1', name, isMember: name !== 'other' && name !== 'private' }
  }
  async user(id: string) {
    return USERS[id]
  }
  cachedName(id: string) {
    return USERS[id]?.displayName
  }
  async resolveUser(ref: string) {
    const q = ref.replace(/^@/, '').toLowerCase()
    return Object.values(USERS).find(
      (u: any) => u.id === ref || u.name === q || u.displayName.toLowerCase() === q || u.realName.toLowerCase() === q,
    )
  }
  async disconnect() {
    this.connected = false
  }
}
