// muxboard patrol report —— 单聊给 owner 发汇总；免打扰时段不发。见设计第 3.8 节。

import { requireFlag } from '../../args.js';
import { MuxError } from '../../errors.js';
import { PatrolErrorCode } from '../../patrol/errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { isDnd } from '../../patrol/rules.js';
import { ownerOpenId } from '../../patrol/session.js';

/** @type {import('../../context.js').CommandRun} */
export async function run({ flags }, ctx) {
  const text = requireFlag(flags, 'text');
  await assertAssistant(ctx);
  const owner = ownerOpenId(ctx, { required: true });
  if (isDnd(ctx.now().getTime(), ctx.settings.dnd)) {
    throw new MuxError(PatrolErrorCode.DND_DEFERRED, '免打扰时段，汇总没有发送');
  }
  const message_id = await ctx.im.sendToUser(owner, text);
  return { message_id };
}
