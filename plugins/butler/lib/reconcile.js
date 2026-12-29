// 对账：两张待办表不能一起提交，中途崩溃或我直接在表格里改了 M 时，这里补上另一半。
// 各种情况见设计文档第 8.8 节的表，只看未结束的 M，和 B 当前指向的 M。

import { ButlerError, ErrorCode } from './errors.js';
import { checkTransition, closeMineWithTodo, isEnded, isWorkChat, save } from './todo.js';
import { lacksDecision, todoPatch } from './mine.js';

const byId = (rows) => new Map(rows.map((row) => [row.id, row]));

export async function reconcile(ctx) {
  if (isWorkChat(ctx)) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, '对账只在管家单聊里做');
  const { todos: todoTable, mine: mineTable } = ctx.tables;
  return ctx.withWriteLock(async () => {
    const fixed = [];
    const done = (todo, mine, action) => fixed.push({ todo: todo.id, mine: mine.id, action });

    const open = await mineTable.list([['status', '==', '待处理'], ['from_todo', 'non_empty']], { sort: [['created_at', 'asc']] });
    const waiting = await todoTable.list([['status', '==', '等我处理']]);
    const todos = byId([...open.length ? await todoTable.listIn('id', open.map((m) => m.from_todo)) : [], ...waiting]);
    const current = byId(waiting.some((t) => t.mine_id) ? await mineTable.listIn('id', waiting.map((t) => t.mine_id).filter(Boolean)) : []);

    for (const mine of open) {
      const todo = todos.get(mine.from_todo);
      if (!todo) continue;
      if (isEnded(todo)) {
        await closeMineWithTodo(ctx, mine, todo);
        done(todo, mine, `管家待办${todo.status}，跟着结束我的待办`);
      } else if (todo.mine_id === mine.id) {
        if (todo.status === '等我处理') continue;
        await save(ctx, mine, { status: '已完成', result: mine.kind === '待决定' ? todo.decision : null });
        done(todo, mine, '补写我的待办状态为已完成');
      } else if (!(todo.status === '等我处理' && current.get(todo.mine_id)?.status === '待处理')) {
        // 已经指向另一条未结束的 M 时不动，否则两条会来回抢
        const saved = await save(ctx, todo, { status: '等我处理', mine_id: mine.id });
        todos.set(todo.id, saved);
        current.set(mine.id, mine);
        done(todo, mine, '补写管家待办状态为等我处理');
      }
    }

    for (const { id } of waiting) {
      const todo = todos.get(id);
      const mine = current.get(todo.mine_id);
      if (!mine || !isEnded(mine) || lacksDecision(mine)) continue;
      const patch = todoPatch(ctx, todo, mine, { status: mine.status }, mine.result);
      checkTransition(todo, 'mine_closed', patch.status);
      const saved = await save(ctx, todo, patch);
      // 管家待办也结束的由它那边报
      if (isEnded(saved) && !mine.closed_reported_at) await mineTable.update(mine.record_id, { closed_reported_at: ctx.now() });
      done(todo, mine, `按我的待办的结果，把管家待办改为${saved.status}`);
    }
    return { fixed };
  });
}
