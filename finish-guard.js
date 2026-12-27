// One observer per native turn. Never touch global fetch, the host processor,
// or another extension's event subscriptions. Do not log prompts or message text.
import * as core from '../../../../script.js';
import { SWIPE_STATE } from '../../../constants.js';
import { getContext } from '../../../extensions.js';
import { keyOf } from './revisions.js?v=3.5.1-fast.5';
import { mvuBusy } from './mvu-compat.js?v=3.5.1-fast.5';

const PROTECT_MS = 90000;
const SETTLE_MS = 15000;
const usable = m => m && !m.is_user && !m.is_system && typeof m.mes === 'string'
    && m.mes.trim() && m.mes.trim() !== '...';
const pendingTools = s => s?.toolCalls?.length || s?.isStopped || s?.abortController?.signal.aborted;

export function createFinishGuard({ current, owns, occupied, update, mark, isRewrite }) {
    let turn, timer, writing = false;
    const history = [];
    function log(stage) {
        const ctx = getContext();
        const s = ctx.streamingProcessor;
        const row = { time: new Date().toLocaleTimeString(), stage,
            turn: isRewrite() ? '重写' : '首轮', floor: turn?.index ?? ctx.chat.length - 1,
            swipe: ctx.chat.at(-1)?.swipe_id ?? 0, stream: !s ? '无' : s.isStopped ? '停止' : s.isFinished ? '结束' : '接收',
            send: !!core.is_send_press, saving: !!core.isChatSaving, mvu: mvuBusy() };
        history.push(row);
        if (history.length > 48) history.shift();
        console.info('[Auto Rewrite 5]', JSON.stringify(row));
    }
    function clear() {
        clearInterval(timer);
        timer = turn = undefined;
    }
    function valid(t) {
        if (!t || turn !== t || !current(t.job)) return false;
        const ctx = getContext(), m = ctx.chat[t.index];
        return !!(ctx.characterId != null && !!ctx.getCurrentChatId() && !ctx.groupId && keyOf(ctx) === t.key
            && t.index === ctx.chat.length - 1 && m === t.message && usable(m)
            && (m.swipe_id ?? 0) === t.swipe && (!t.job || owns(t.job)));
    }
    function ready(t) {
        if (!valid(t) || occupied() || core.isChatSaving || core.is_send_press) return false;
        const ctx = getContext(), s = ctx.streamingProcessor, m = t.message;
        if ((s && s !== t.stream) || (s && (!s.isFinished || pendingTools(s))) ||
            ctx.powerUserSettings?.auto_continue?.enabled || ctx.powerUserSettings?.auto_swipe) return false;
        if (m.mes !== t.text || Date.now() - t.stable < SETTLE_MS) return false;
        if (t.job && (!t.job.inplace || m !== t.job.source || t.swipe !== t.job.targetSwipe
            || m.swipes?.length !== t.swipe + 1 || m.swipes[t.job.attempt.swipeId] !== t.job.attempt.text)) return false;
        return m.swipes?.[t.swipe] === m.mes;
    }
    function ended(job, fromReceive = false) {
        const ctx = getContext(), s = ctx.streamingProcessor;
        const index = ctx.chat.length - 1, m = ctx.chat[index];
        if (!current(job) || !usable(m) || ctx.groupId || core.is_send_press ||
            (s ? !s.isFinished || pendingTools(s) || s.messageId !== index : !fromReceive)) return;
        if (job && (!job.inplace || !job.nativeStarted || !owns(job) || m !== job.source
            || m.swipe_id !== job.targetSwipe || m.swipes?.[job.targetSwipe] !== m.mes)) return;
        if (turn && turn.job === job && turn.message === m && (turn.stream === s || !s)) return;
        clear();
        const now = Date.now();
        turn = { job, stream:s, index, key:keyOf(ctx), message:m, swipe:m.swipe_id ?? 0, text:m.mes,
            start:now, stable:now, phase:'', saved:false, attempted:false };
        if (job) {
            job.replyReceived = true;
            job.receivedAt = now;
            // The request has ended. Don't let a variable model pick up the
            // rewrite draft, instructions or borrowed model during a long wait.
            job.releaseInputs?.();
        }
        log('已收到正文');
        timer = setInterval(tick, 1000);
        tick();
    }
    async function protect(t, reload) {
        if (writing || !ready(t)) return false;
        const ctx = getContext();
        writing = true;
        t.attempted = true;
        try {
            if (t.job && !mark(t.job)) throw Error('missing transaction');
            log('请求保稿');
            if (await ctx.saveChat() === false) throw Error('save rejected');
            if (!valid(t) || t.text !== t.message.mes || t.message.swipes?.[t.swipe] !== t.text) return false;
            t.saved = true;
            if (t.job) t.job.protectedText = t.text;
            log('保稿保存已返回');
            if (reload && ready(t) && (!mvuBusy() || Date.now() - t.start >= 180000)) {
                globalThis.location.reload();
            }
            return true;
        } catch {
            if (turn === t) {
                log('保稿失败');
                globalThis.toastr?.warning('保稿未确认，请先复制正文，暂勿刷新。');
            }
            return false;
        } finally { writing = false; update(); }
    }
    function tick() {
        const t = turn;
        if (!valid(t)) { clear(); return; }
        const ctx = getContext();
        if (!t.job && !ctx.streamingProcessor && !core.isChatSaving && !mvuBusy()) {
            log('首轮已释放');
            clear(); update(); return;
        }
        if (t.message.mes !== t.text) {
            t.text = t.message.mes; t.stable = Date.now(); t.saved = false;
        }
        // A settled host may still leave a third-party wrapper around swipe.to
        // pending. Only resolve our own waiter after a saved pair and a second
        // idle interval. Never detach a live host processor or clear a lock.
        if (t.job && t.saved && !writing && !ctx.streamingProcessor && !mvuBusy() &&
            core.swipeState !== SWIPE_STATE.SWIPING && core.swipeState !== SWIPE_STATE.EDITING && ready(t)) {
            t.idleSince ??= Date.now();
            if (Date.now() - t.idleSince >= 5000 && t.job.resolveIdle) {
                log('酒馆已空闲，结束版本等待');
                t.job.resolveIdle();
                t.job.resolveIdle = undefined;
            }
        } else t.idleSince = undefined;
        const phase = mvuBusy() ? '等待变量解析' : core.isChatSaving ? '等待保存'
            : ctx.streamingProcessor ? '等待酒馆收尾' : '等待版本切换';
        if (phase !== t.phase) { log(phase); t.phase = phase; }
        if (Date.now() - t.start >= PROTECT_MS && !t.attempted && ready(t)) void protect(t, false);
        update();
    }
    function state() {
        const t = turn;
        if (!valid(t)) return null;
        const seconds = Math.max(0, Math.floor((Date.now() - t.start) / 1000));
        return { seconds, saved:t.saved, label: (t.saved ? '已保稿' : '已收稿') + ' · ' + t.phase,
            slow: seconds >= 30, canReload: !writing && seconds >= 30 && (!mvuBusy() || seconds >= 180) && ready(t) };
    }
    async function rescue() {
        const t = turn;
        if (!state()?.canReload) return false;
        if (!await globalThis.confirm(t.job
            ? '将保存原稿与当前重写稿并刷新酒馆。未完成的插件回调会中断，变量可能需要重新处理。继续吗？'
            : '将保存当前回复并刷新酒馆。未完成的插件回调会中断，刷新后请手动重写。继续吗？')) return false;
        if (turn !== t || !state()?.canReload) return false;
        return protect(t, true);
    }
    function copy() {
        const t = turn;
        if (!valid(t)) return;
        const text = t.job ? '【原稿】\n' + t.job.attempt.text + '\n\n【重写稿】\n' + t.message.mes : t.message.mes;
        return text;
    }
    return { ended, clear, state, rescue, copy, log, history: () => history.slice() };
}
