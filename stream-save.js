import * as core from '../../../../script.js';

// In SillyTavern's streaming path the completed processor stays installed until
// onFinishStreaming awaits saveChatConditional. Starting a swipe with that
// processor still installed can abort it or let it clear the new processor.
// Observe only this response instance. No global fetch/save/stop hooks.
let watch;

function wrapOnce(object, key, wrap) {
    const original = object[key];
    const own = Object.hasOwn(object, key);
    const restore = () => {
        if (object[key] !== wrapped) return;
        if (own) object[key] = original;
        else delete object[key];
    };
    async function wrapped(...args) {
        restore();
        return wrap(() => original.apply(this, args), args);
    }
    object[key] = wrapped;
    return restore;
}

export function resetStreamWatch() {
    watch?.restore?.();
    watch = undefined;
}

export function observeStream(stream, key) {
    if (stream === watch?.stream || !Object.isExtensible(stream)
        || typeof stream.onFinishStreaming !== 'function'
        || typeof stream.finalizeIntermediaryMessage !== 'function') return;
    resetStreamWatch();
    const entry = { stream, key };
    watch = entry;
    try {
        entry.restore = wrapOnce(stream, 'onFinishStreaming', async (finish, [index]) => {
            // Let all receive/render listeners (including MVU) finish first.
            try {
                entry.restore = wrapOnce(stream, 'finalizeIntermediaryMessage', async (finalize, args) => {
                    const result = await finalize();
                    if (args[0] === index && args[2]?.unlockUI === true && !core.isChatSaving) {
                        entry.index = index;
                        entry.source = core.chat?.[index];
                    }
                    return result;
                });
            } catch { return finish(); }
            const released = new Promise(resolve => { entry.release = resolve; });
            try {
                const native = Promise.resolve(finish());
                // A rewrite request can let Generate finish clearing its old
                // processor while the real save continues, with native error handling.
                native.catch(error => {
                    if (entry.released) {
                        console.error('[Auto Rewrite] Native stream finalization failed', error);
                        globalThis.toastr?.warning('首轮回复收尾异常，请检查聊天是否已保存。');
                    }
                });
                return await Promise.race([native, released]);
            } finally {
                if (watch === entry) resetStreamWatch();
            }
        });
    } catch { watch = undefined; }
}

export function releaseFinishedStream(ctx, reply) {
    const entry = watch;
    const stream = ctx.streamingProcessor;
    if (!entry?.release || entry.released || stream !== entry.stream || !stream.isFinished
        || stream.isStopped || stream.abortController?.signal.aborted || core.is_send_press || !core.isChatSaving
        || ctx.powerUserSettings?.auto_continue?.enabled || ctx.powerUserSettings?.auto_swipe
        || entry.key !== reply.key || entry.index !== reply.index || entry.source !== reply.message
        || ctx.chat.at(-1) !== reply.message || ctx.groupId) return;
    entry.released = true;
    entry.release();
}
