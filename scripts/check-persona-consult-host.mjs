// Isolated DSH session/agent/tool stack; no network, real QQ gateway or user profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.argv[2]) throw new Error('Pass the isolated DSH installation root containing node_modules');
const temp = mkdtempSync(join(tmpdir(), 'consult-'));
process.env.DSH_HOME = temp;
process.env.HOME = temp;
process.env.USERPROFILE = temp;
const host = name => pathToFileURL(join(process.argv[2], 'node_modules/@deepseek-ai', name, 'lib/index.js')).href;
const app = name => import(pathToFileURL(join(root, 'dist', name + '.js')).href);
const { Context } = await import(host('cordis'));
const { createUserMessage } = await import(host('dsh-llm'));
const { SessionManager } = await app('session/session-manager');
const { registerPersonaConsult, PERSONA_ASK } = await app('session/persona-consult');
const { PersonaStore } = await app('features/persona-store');
const { wireHostSessionEvents } = await app('gateway/bootstrap');
const { runInboundTurn } = await app('transport/agent-turn');
const { ConfigSchema } = await app('config');
const ctx = new Context();
const ptc = process.argv.includes('--ptc');
const cold = process.argv.includes('--cold');
const fibers = [], handles = [], routed = [];
const log = { debug() {}, info() {}, warn: console.warn, error: console.error };
const agentInput = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
const entered = Promise.withResolvers(), resume = Promise.withResolvers();
let manager, to, from, received, result;
let sent = false;
const owner = 'owner';
ctx.provide('llm', {
  imageRequestPricing: () => undefined,
  async *stream() {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'offline summary' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  },
  prepareCall: async config => ({ config, async *stream(options) {
    const body = JSON.stringify(options.messages);
    let text = 'recipient history';
    if (body.includes('ASK-ORIGIN')) {
      if (!sent) {
        sent = true;
        const args = ptc ? { code: '/* offline binding fixture */', description: 'Offline persona consultation' }
          : { persona: 'peer', question: 'ASK-QUESTION' };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'ask1',
          name: ptc ? 'run_code' : PERSONA_ASK, arguments: JSON.stringify(args) } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      result = body;
      if (!received) entered.reject(new Error('Target did not receive request: ' + body.slice(-460)));
      text = 'owner answer';
    } else if (body.includes('ASK-QUESTION')) {
      received = body;
      entered.resolve();
      await resume.promise;
      text = 'PRIVATE-REPLY';
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }),
});
const mount = async (name, config = {}) => {
  const plugin = await import(host(name));
  const fiber = ctx.plugin(plugin.default ?? plugin, { ...config, includeRuntimeContext: false, personaPrefix: 'isolated', maxParallelToolCalls: 1 });
  fibers.push(fiber);
  await fiber.await();
};
const create = async id => {
  const h = await ctx.agents.create({ sessionId: id, meta: { cwd: temp, delegationDepth: 0 }, agentOptions: { provider: 'offline', model: 'offline' } });
  handles.push(h);
  return h.agent;
};
const deadline = setTimeout(() => { console.error('host acceptance timed out'); process.exit(2); }, 20000);
try {
  await mount('dsh-session-store');
  if (cold) await mount('dsh-session-persistence-jsonl', { root: join(temp, 'sessions') });
  await mount('dsh-session-data-persisted');
  if (ptc) {
    // Actual PTC registry + invocation pipeline, deterministic in-memory program driver.
    ctx.provide('workingDirectory', { ensure: async () => temp });
    ctx.provide('ptcRuntime', {
      language: 'typescript', retainsState: false,
      resolve: input => ({ ...input, timeoutMs: 10000 }),
      async run(spec) {
        const text = await spec.bindings[0].functions[PERSONA_ASK]({ persona: 'peer', question: 'ASK-QUESTION' });
        return { output: [{ type: 'text', text }], outputTruncated: false };
      },
    });
  }
  const registry = ptc ? 'dsh-tool-registry-ptc' : 'dsh-tool-registry-native';
  for (const name of ['dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', registry, 'dsh-agent-loop']) {
    await mount(name);
  }
  // The Web controller is replaced only for routing. DSH owns the actual create, dispose and resume.
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] });
  ctx.provide('sessionController', { async resolveAgent(id) {
    if (ctx.agents.get(id)) return { agent: ctx.agents.get(id) };
    assert(cold && id === to.session.id);
    const h = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'offline', model: 'offline' } })
      .catch(err => { entered.reject(err); throw err; });
    handles.push(h);
    assert.notEqual(h.agent, to);
    to = h.agent;
    return { agent: to };
  } });
  await mount('dsh-tool-session-control');
  const store = new PersonaStore({ dir: temp, statePath: join(temp, 'state.json') });
  writeFileSync(join(temp, 'default.direct.md'), 'OWNER-PERSONA');
  writeFileSync(join(temp, 'peer.direct.md'), 'RECIPIENT-PERSONA');
  const config = ConfigSchema({ appId: 'local', ownerOpenid: owner, cwd: temp, personaConsult: true });
  manager = new SessionManager(ctx, ctx.agents, config, log, { prefsPath: join(temp, 'prefs.json'), memoryDir: temp });
  manager.personaStore = store;
  const chat = manager.sessionKey('c2c', owner);
  from = await create(manager.sessionIdFor('c2c', owner));
  to = await create(randomUUID());
  to.followup(agentInput('A-PRIVATE-HISTORY')); await to.whenIdle();
  store.rememberSession(owner, 'peer', to.session.id, 'c2c');
  if (cold) {
    await handles.pop().dispose();
    assert.equal(ctx.agents.get(to.session.id), undefined);
  }
  const ownerRecord = await manager.getOrCreate('c2c', owner, owner, { scope: 'c2c', targetId: owner });
  manager.retiredSessionIds.set(to.session.id, chat);
  assert.equal(manager.findBySessionId(to.session.id), ownerRecord);
  const consult = registerPersonaConsult(ctx, manager, config, log);
  assert(consult); manager.personaConsult = consult;
  wireHostSessionEvents(ctx, manager, { isSilentCapturing: () => false, routeSessionEvent: s => routed.push(s.header.id) });
  assert(ctx.tools.getRegistration(PERSONA_ASK, from));
  const request = agentInput('ASK-ORIGIN');
  const pending = runInboundTurn(from, request, new AbortController().signal, () => consult.noteInbound(ownerRecord, request.id));
  await entered.promise;
  assert.equal(ctx.tools.getRegistration(PERSONA_ASK, to), undefined);
  assert(ctx.tools.checkGuards({ agent: to, name: 'session_send_message' }));
  assert.equal(ctx.tools.checkGuards({ agent: from, name: PERSONA_ASK }), undefined);
  assert.equal(await manager.switchPersona(owner, 'peer', 'c2c'), 'busy');
  assert.equal(await manager.startNewSession('c2c', owner, { handoff: false }), 'busy');
  resume.resolve();
  await pending;
  assert.match(result, /PRIVATE-REPLY/);
  assert.equal(consult.consumePrivateResult(from, 'ask1'), true);
  assert.equal(consult.consumePrivateResult(from, 'ask1'), false);
  assert.match(received, /A-PRIVATE-HISTORY/);
  assert.match(received, /RECIPIENT-PERSONA/);
  assert.doesNotMatch(received, /ASK-ORIGIN|OWNER-PERSONA/);
  assert(!routed.includes(to.session.id) && routed.includes(from.session.id));
  assert.equal(ctx.tools.checkGuards({ agent: to, name: 'session_send_message' }), undefined);
  assert.equal(manager.getSessionRecord('c2c', owner), ownerRecord);
  assert.equal(await manager.switchPersona(owner, 'peer', 'c2c'), 'ok');
  assert.equal(manager.sessionIdFor('c2c', owner), to.session.id);
  assert.equal(store.sessionFor(owner, 'default', 'c2c'), from.session.id);
  const next = await manager.getOrCreate('c2c', owner, owner, { scope: 'c2c', targetId: owner });
  assert.equal(next.agent, to);
  assert(!consult.receiving(to.session.id));
  console.log('PASS:', registry, cold ? 'resume' : 'live', 'two agents; separate histories; reply isolated; busy switch/new; post-turn rebind');
} finally {
  resume.resolve();
  if (manager) await manager.disposeAll();
  for (const handle of handles.reverse()) await handle.dispose();
  for (const fiber of fibers.reverse()) await fiber.dispose();
  clearTimeout(deadline);
}
