// 只有我和 Bot 的源群：没有同事可打扰，所以用我的身份把管家拉进去，直接在群里办。
//
// 进过哪些群记在 state.json 的 joins 里：拉之前先记「不确定」，中途崩溃也不会漏掉告诉我；
// 拉进去以后又不在群里的，是我移出去的，不再拉。拉不进去的原因记在 join_errors，由巡检告诉我一次。

import { ErrorCode } from './errors.js';
import { botOnlyChat, chatNames } from './chat.js';
import { formatDay } from './time.js';

/** 没有「以我的身份加群成员」的授权。 */
const JOIN_SCOPE = 'im:chat.members:write_only';

const putJoin = (ctx, chatId, record) => ctx.state.update((state) => {
  if (record) state.joins[chatId] = { at: ctx.now(), reported: false, ...record };
  else delete state.joins[chatId];
});

/** 管家不在这个群了，以后不再拉。 */
export const markLeft = (ctx, chatId) => putJoin(ctx, chatId, { status: 'left', reported: true });

const putError = (ctx, key, message) => ctx.state.update((state) => {
  state.join_errors[key] = { message, day: formatDay(ctx.now()) };
});

/**
 * 确认管家能在源群里办这件事，必要时拉它进群。任何一步不成都返回 null，由调用方改用影子群。
 * @param {object|undefined} row 群档案里的这一行
 * @returns {Promise<{joined: boolean}|null>} joined 表示这次进的群，要告诉我
 */
export async function joinSource(ctx, chatId, row) {
  if (row?.ignored) return null;
  const { app_id: appId } = ctx.config;
  // 查不出来就当作不是
  const look = () => botOnlyChat(ctx.lark.user, chatId, ctx.config).catch(() => null);
  return ctx.withLock(`join-${chatId}`, async () => {
    const before = await look();
    if (!before?.only_bots) return null;
    const known = ctx.state.read().joins[chatId];
    const enter = async (joined) => {
      if (joined) await putJoin(ctx, chatId, { status: 'joined' });
      if (row && !row.butler_in_chat) await ctx.tables.chats.update(row.record_id, { butler_in_chat: true });
      return { joined };
    };
    if (before.butler_in) {
      // 我又把它加回来了
      if (known?.status === 'left') await putJoin(ctx, chatId, { status: 'joined', reported: true });
      return enter(['unsure', 'pending'].includes(known?.status));
    }
    if (known && known.status !== 'unsure') return null;

    await putJoin(ctx, chatId, { status: 'unsure' });
    let error = null;
    let data = null;
    try {
      data = await ctx.lark.user(['im', 'chat.members', 'create', '--chat-id', chatId, '--member-id-type', 'app_id', '--succeed-type', '1',
        '--data', JSON.stringify({ id_list: [appId] })]);
    } catch (e) {
      error = e;
    }
    // 接口成功不等于进去了，报错也可能已经进去了，都以成员名单为准
    const after = await look();
    if (after?.butler_in) return enter(true);

    const name = (await chatNames(ctx, [chatId])).get(chatId);
    if (data?.pending_approval_id_list?.length) {
      await putJoin(ctx, chatId, { status: 'pending', reported: true });
      await putError(ctx, `${chatId}:join_pending`, `管家进「${name}」要群主或管理员审批，这次先用影子群办。同意之后，这个群的新待办会直接在群里办`);
      return null;
    }
    // 查不到名单时留着「不确定」，下次再核对
    if (after) await putJoin(ctx, chatId, null);
    if (error?.code === ErrorCode.AUTH_REQUIRED) {
      await putError(ctx, 'join_auth', `「${name}」里只有你和 Bot，本可以直接在群里办，但拉管家进群没有授权（${JOIN_SCOPE}），改用了影子群。想用的话说「初始化管家」补授权：${error.message}`);
    } else {
      await putError(ctx, `${chatId}:join_failed`, `没能把管家拉进「${name}」，改用了影子群：${error?.message ?? '飞书没有报错，但管家不在成员名单里'}`);
    }
    return null;
  });
}

/**
 * 扫描列出管家所在的群之后，更新进群记录：审批通过的要告诉我，不在了的以后不再拉。
 * @param {Set<string>} butlerIn 管家所在的群
 * @param {string[]} lost 群档案里写着管家在、实际已经不在的群
 * @param {number} asOf 名单是什么时候列的，之后才进的群不看
 */
export async function syncJoins(ctx, butlerIn, lost, asOf) {
  const { joins } = ctx.state.read();
  const left = new Set(lost.filter((id) => !(joins[id]?.at >= asOf)));
  const entered = [];
  for (const [id, { status, at }] of Object.entries(joins)) {
    if (at >= asOf) continue;
    if (butlerIn.has(id) && ['unsure', 'pending'].includes(status)) entered.push(id);
    if (!butlerIn.has(id) && status === 'joined') left.add(id);
  }
  for (const id of entered) await putJoin(ctx, id, { status: 'joined' });
  for (const id of left) if (joins[id]?.status !== 'left') await markLeft(ctx, id);
}
