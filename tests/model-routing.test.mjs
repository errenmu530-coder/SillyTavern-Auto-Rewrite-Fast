// Run with node --test tests/model-routing.test.mjs. No network or API keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const moduleCode = readFileSync(new URL('../model-routing.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '').replace('export function', 'function');
const selection = { profileId: 'second' };
const makeRequest = (type, messages) => ({
    type, messages, model: 'primary', chat_completion_source: 'custom', custom_url: 'https://primary.invalid',
    custom_include_headers: 'primary-only', custom_include_body: 'primary-only',
    secret_id: 'primary-id', stream: true, tools: [{ name: 'test' }],
});

function fixture(tt = false) {
    const control = { value: 'custom', options: ['custom', 'vertexai', 'custom_openai_responses'].map(value => ({ value })) };
    const handlers = new Map();
    const live = {
        chat_completion_source: 'custom', custom_api_format: 'openai_compat',
        custom_model: 'primary', vertexai_model: 'old', vertexai_region: 'initial',
    };
    const profile = { id: 'second', api: 'vertexai', mode: 'cc', model: 'gemini-4-argon',
        'api-url': 'asia-east1', 'secret-id': 'second-id' };
    const saved = [], errors = [];
    const ctx = {
        mainApi: 'openai', chatCompletionSettings: live,
        extensionSettings: { connectionManager: { profiles: [profile] } },
        eventTypes: { CHAT_COMPLETION_SETTINGS_READY: 'send', GENERATE_AFTER_DATA: 'prompt' },
        eventSource: {
            on(key, fn) { handlers.set(key, fn); },
            removeListener(key, fn) { if (handlers.get(key) === fn) handlers.delete(key); },
        },
        saveSettingsDebounced() { saved.push(live.chat_completion_source); },
    };
    const openAI = {
        applyAdditionalParametersToRequest() {},
        async createGenerationParameters(settings, model, type, messages, { toolData }) {
            assert.equal(toolData, null);
            return { generate_data: { type, messages, model, chat_completion_source: settings.chat_completion_source,
                vertexai_region: settings.vertexai_region, custom_include_headers: 'vertex-only' } };
        },
    };
    const routing = runInNewContext(moduleCode + '\ncreateModelRouting()', {
        getContext: () => ctx, CONNECT_API_MAP: { vertexai: { selected: 'openai', source: 'vertexai' } },
        getChatCompletionModel: settings => settings[settings.chat_completion_source + '_model'],
        settingsToUpdate: { chat_completion_source: ['#chat_completion_source', 'chat_completion_source', false, true],
            model: ['', 'vertexai_model', false, true], custom: ['', 'custom_model', false, true] },
        structuredClone, document: { getElementById: () => control }, console: { error: (...args) => errors.push(args) },
        __TAURITAVERN_HOST__: tt ? { platform: 'android' } : null, openAI,
    });
    return { routing, live, profile, saved, errors, openAI, control, handlers, ctx,
        start: (accept = () => true) => routing.acquire(selection, accept, 'swipe'),
        emit: (key, ...args) => handlers.get(key)?.(...args) };
}

test('TT sends only the owned prompt once and never borrows the main connection', async () => {
    const f = fixture(true);
    const initial = structuredClone(f.live);
    const prompt = [{ role: 'system' }, { role: 'user' }];
    let accepted = true;
    const route = await f.start(() => accepted);
    assert.deepEqual(f.live, initial);
    assert.equal(f.control.value, 'custom');
    route.expect('swipe');
    f.emit('prompt', { prompt }, false);
    for (const req of [makeRequest('quiet', prompt), makeRequest('swipe', [prompt[0], {}])]) {
        f.emit('send', req);
        assert.equal(req.secret_id, 'primary-id');
    }
    accepted = false;
    const mvu = makeRequest('swipe', prompt);
    f.emit('send', mvu);
    assert.equal(mvu.model, 'primary');
    accepted = true;
    const data = makeRequest('swipe', [...prompt]);
    f.emit('send', data);
    assert.equal(data.chat_completion_source, 'vertexai');
    assert.equal(data.model, 'gemini-4-argon');
    assert.equal(data.secret_id, 'second-id');
    assert.equal(data.vertexai_region, 'asia-east1');
    assert.equal(data.custom_include_headers, 'vertex-only');
    assert.equal(data.custom_url, undefined);
    assert.equal(data.custom_include_body, undefined);
    assert.equal(data.stream, true);
    assert.equal(data.tools[0].name, 'test');
    const next = makeRequest('swipe', prompt);
    f.emit('send', next);
    assert.equal(next.model, 'primary');
    route.release();
    assert.deepEqual(f.live, initial);
    assert.equal(f.saved.length, 0);
    assert.equal(f.handlers.size, 0);
});

test('TT cancellation and stale event callbacks never redirect the next generation', async () => {
    const f = fixture(true);
    const route = await f.start();
    const prompt = [{}];
    route.expect('swipe');
    f.emit('prompt', { prompt }, false);
    const stale = f.handlers.get('send');
    route.release();
    route.release();
    const next = makeRequest('swipe', prompt);
    stale(next);
    assert.equal(next.chat_completion_source, 'custom');
    assert.equal(next.secret_id, 'primary-id');
});

test('TT preflight failure leaves no settings or listeners behind and permits retry', async () => {
    const f = fixture(true);
    const builder = f.openAI.createGenerationParameters;
    f.openAI.createGenerationParameters = async () => { throw Error('builder'); };
    await assert.rejects(f.start(), /builder/);
    assert.equal(f.live.chat_completion_source, 'custom');
    assert.equal(f.handlers.size, 0);
    f.openAI.createGenerationParameters = builder;
    (await f.start()).release();
});

test('listener registration can throw after attaching', async () => {
    for (const tt of [true, false]) {
        const f = fixture(tt);
        const on = f.ctx.eventSource.on;
        f.ctx.eventSource.on = (key, fn) => { on(key, fn); if (key === 'send') throw Error('attach'); };
        await assert.rejects(f.start(), /attach/);
        assert.equal(f.live.chat_completion_source, 'custom');
        assert.equal(f.handlers.size, 0);
        f.ctx.eventSource.on = on;
        (await f.start()).release();
    }
});

test('a setter throwing after mutation rolls back every borrowed field', async () => {
    const f = fixture();
    let model = 'old';
    Object.defineProperty(f.live, 'vertexai_model', {
        get: () => model, set(value) { model = value; if (value !== 'old') throw Error('setter'); },
    });
    await assert.rejects(f.start(), /setter/);
    assert.equal(f.live.vertexai_model, 'old');
    assert.equal(f.live.chat_completion_source, 'custom');
    assert.equal(f.control.value, 'custom');
    assert.equal(f.handlers.size, 0);
    assert.deepEqual(f.saved, ['custom']);
});

test('fallback restores the source even if modified, retains independent edits and UI aliases', async () => {
    const f = fixture();
    f.control.value = 'custom_openai_responses';
    f.live.custom_api_format = 'openai_responses';
    const route = await f.start();
    assert.equal(f.live.chat_completion_source, 'vertexai');
    assert.equal(f.control.value, 'vertexai');
    route.expect('swipe');
    const data = { type: 'swipe', chat_completion_source: 'vertexai' };
    f.emit('send', data);
    assert.equal(data.secret_id, 'second-id');
    f.live.chat_completion_source = 'other';
    f.live.vertexai_model = 'edited';
    route.release();
    route.release();
    assert.equal(f.live.chat_completion_source, 'custom');
    assert.equal(f.control.value, 'custom_openai_responses');
    assert.equal(f.live.vertexai_model, 'edited');
    assert.equal(f.live.vertexai_region, 'initial');
    assert.deepEqual(f.saved, ['custom']);
});

test('failed removal and failed autosave do not prevent rollback or subsequent rewrites', async () => {
    const f = fixture();
    const route = await f.start();
    route.expect('swipe');
    f.ctx.eventSource.removeListener = () => { throw Error('detach'); };
    f.ctx.saveSettingsDebounced = () => { throw Error('save'); };
    route.release();
    assert.equal(f.errors.length, 2);
    const req = { type: 'swipe', chat_completion_source: 'vertexai' };
    f.emit('send', req);
    assert.equal(req.secret_id, undefined);
    assert.equal(f.live.chat_completion_source, 'custom');
    assert.equal(f.control.value, 'custom');
    (await f.start()).release();
});

test('reverse proxy remains on native validation path and concurrent borrowing is rejected', async () => {
    const f = fixture(true);
    f.live.reverse_proxy = 'https://proxy.invalid';
    const route = await f.start();
    assert.equal(f.live.chat_completion_source, 'vertexai');
    await assert.rejects(f.start(), /上一轮/);
    route.release();
    assert.equal(f.live.chat_completion_source, 'custom');
});

test('current API is a no-op, model-only overrides keep the main source and custom stream hint', async () => {
    const f = fixture(true);
    (await f.routing.acquire({}, () => true)).release();
    assert.equal(f.handlers.size, 0);
    assert.equal(f.saved.length, 0);
    const route = await f.routing.acquire({ model: 'other' }, () => true, 'normal');
    assert.equal(f.live.custom_model, 'other');
    route.expect('normal');
    const data = makeRequest('normal', [{}]);
    f.emit('send', data);
    assert.equal(data[Symbol.for('st.auto-rewrite.custom-stream')], true);
    route.release();
    assert.equal(f.live.custom_model, 'primary');
    assert.equal(f.live.chat_completion_source, 'custom');
});
