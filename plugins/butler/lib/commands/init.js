// init：建表或绑定、准备管家后台群、自检。只在管家单聊的真人回合里用。
//
// 身份：建表、补列、检查表结构用我的身份，其余用管家身份。
//
// open_id 取自 `whoami --as user`，它同时返回授权所属的应用，可以核对 open_id 确实属于管家应用。
//
// 删列只在 --tidy 里做，--create 和 --bind 不删任何列：删了恢复不了，要我先同意。
//
// 单聊 ID 取自 BOTMUX_CHAT_ID：lark-cli 不能以 Bot 身份列单聊；以我的身份列出的单聊只给出对方类型和 ID，
// 帮助里没有说明 Bot 单聊如何对应到应用，所以不用。会话类型看 botmux 同时注入的 BOTMUX_CHAT_TYPE，
// 只在它是 p2p、且 BOTMUX_LARK_APP_ID 就是管家应用时才采用。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag } from '../args.js';
import { DEFAULT_BOTMUX_URL, configProblems, readConfig, requireConfig, writeConfig } from '../config.js';
import { userOpenId } from '../lark.js';
import { alignBase, createBase, dropRetired, inspectBase, missingNames, parseBaseToken, retiredNames, setViews } from '../provision.js';
import { createTables } from '../table.js';
import { createGroup } from '../botmux.js';
import { chatPrivacy, chatState, listChats, muteStates } from '../chat.js';

const BACKSTAGE_NAME = '[管家后台]';

/** 当前会话是管家单聊时返回它的 ID，否则 null。 */
function currentP2p(env, appId) {
  const isP2p = env.BOTMUX_CHAT_TYPE === 'p2p' && env.BOTMUX_LARK_APP_ID === appId;
  return isP2p && /^oc_\w+$/.test(env.BOTMUX_CHAT_ID ?? '') ? env.BOTMUX_CHAT_ID : null;
}

/**
 * 新建或绑定表格并写配置。整段持有写锁，两个 init 同时跑也只建一套。
 * 新建时，表格一建好就先记下 base_token：后面补表失败，重跑会接着补，不会再建一个。
 */
async function provision(ctx, lark, appId, bindTo) {
  const openId = await userOpenId(lark, appId);
  return ctx.withWriteLock(async () => {
    const old = readConfig(ctx.home);
    const config = {
      ...old,
      app_id: appId,
      open_id: openId,
      botmux_url: old?.botmux_url ?? DEFAULT_BOTMUX_URL,
      settings: old?.settings ?? {},
    };
    if (old && old.app_id !== appId) {
      // 换了管家应用，原来的单聊和后台群都不再适用
      delete config.p2p_chat_id;
      delete config.backstage_chat_id;
    }
    let action;
    if (bindTo !== undefined) {
      action = 'bound';
      config.base_token = parseBaseToken(bindTo);
      if (config.base_token !== old?.base_token) delete config.views_set;
      if (config.base_token !== old?.base_token || !config.url) config.url = /^https?:/.test(bindTo) ? bindTo : null;
    } else if (old?.base_token) {
      action = 'reused';
    } else {
      action = 'created';
      Object.assign(config, await createBase(lark.user, ctx.template), { views_set: [] });
      writeConfig(ctx.home, config);
    }
    const { tables, added, conflicts } = await alignBase(lark.user, config.base_token, ctx.template);
    if (conflicts.length) return { action: 'conflict', url: config.url, added, conflicts };
    writeConfig(ctx.home, { ...config, tables });
    // 只管自己新建的表格；以前建的没有 views_set，由 --tidy 处理
    const viewErrors = action !== 'bound' && config.views_set ? await ensureViews(ctx, lark) : [];
    return { action, url: config.url, added: action === 'created' ? [] : added, conflicts, viewErrors };
  });
}

/** 给还没设置过显示列的表设置一次并记下来，返回没设置成的原因。在写锁里调用。 */
async function ensureViews(ctx, lark) {
  const config = readConfig(ctx.home);
  const { done, errors } = await setViews(lark.user, config.base_token, config.tables, ctx.template, config.views_set ?? []);
  writeConfig(ctx.home, { ...config, views_set: done });
  return errors;
}

/**
 * 整理旧版本建的表格：补列 → 给已有的行补群组值 → 删掉不用的列 → 设置显示列。
 * 群名以后只从群组列来，所以补群组值中途出错就停下，不删列。每一步都能重跑，做过的会跳过。
 */
async function tidy(ctx, lark) {
  return ctx.withWriteLock(async () => {
    const config = readConfig(ctx.home);
    const openId = await userOpenId(lark, config.app_id);
    if (openId !== config.open_id) throw new ButlerError(ErrorCode.AUTH_REQUIRED, `当前授权的用户 ${openId} 和配置里的 ${config.open_id} 不是同一个人`);
    const { tables, added, conflicts } = await alignBase(lark.user, config.base_token, ctx.template);
    if (conflicts.length) return { action: 'conflict', url: config.url, added, conflicts };
    writeConfig(ctx.home, { ...config, tables });

    const stores = createTables(lark.bot, { ...config, tables }, ctx.template, ctx.withWriteLock, { groupRun: lark.user });
    // 查免打扰的接口只返回我所在的群，借它一次筛 100 个
    const accessible = async (chatIds) => new Set((await muteStates(lark.user, chatIds)).keys());
    const groups = { filled: 0, unfilled: 0 };
    for (const key of Object.keys(ctx.template.tables)) {
      const { filled, unfilled } = await stores[key].fillMissingGroups(accessible);
      groups.filled += filled;
      groups.unfilled += unfilled;
    }
    const deleted = await dropRetired(lark.user, config.base_token, ctx.template);
    const viewErrors = await ensureViews(ctx, lark);
    return { action: 'tidied', url: config.url, added, conflicts, groups, deleted, viewErrors };
  });
}

/** 找到或新建管家后台群，返回群 ID。「查找 → 建群 → 写配置」整段持锁，避免同时跑出两个群。 */
async function ensureBackstage(ctx, lark) {
  return ctx.withLock('backstage', async () => {
    const config = readConfig(ctx.home);
    if (config.backstage_chat_id) {
      const state = await chatState(lark.bot, config.backstage_chat_id);
      if (state === 'ok') return config.backstage_chat_id;
      if (state === 'left') {
        throw new ButlerError(ErrorCode.SHADOW_LEFT, `「${BACKSTAGE_NAME}」（${config.backstage_chat_id}）还在，但管家不在里面，请把管家加回来`);
      }
    }
    // 按创建时间翻页才不会漏群，漏了就会重复建
    const same = (await listChats(lark.bot)).filter((c) => c.name === BACKSTAGE_NAME);
    let chatId = null;
    for (const c of same) {
      // 别人也能建同名群并拉管家进来，所以只复用我在里面、且没有别人的
      if ((await chatPrivacy(lark.bot, c.chat_id, { openId: config.open_id, appId: config.app_id })).private) {
        chatId = c.chat_id;
        break;
      }
    }
    if (!chatId && same.length) {
      throw new ButlerError(ErrorCode.SHADOW_NOT_PRIVATE,
        `已有名为「${BACKSTAGE_NAME}」的群（${same.map((c) => c.chat_id).join('、')}），但里面不是只有你和管家。请移出多余成员、确认你在群里，或给它改名后重试`);
    }
    chatId ??= await createGroup(ctx.botmux, { appId: config.app_id, name: BACKSTAGE_NAME });
    await ctx.withWriteLock(() => writeConfig(ctx.home, { ...readConfig(ctx.home), backstage_chat_id: chatId }));
    return chatId;
  });
}

/**
 * 逐项自检。每项 {name, ok, hint?}；检查本身出错算不通过，不中断其他项。
 * removable 是旧版本留下、可以用 --tidy 删掉的列，不影响使用，不算问题。
 */
async function selfCheck(ctx, lark, config) {
  const checks = [];
  let removable = [];
  const check = async (name, fn) => {
    let hint;
    try {
      hint = await fn();
    } catch (e) {
      hint = e.message;
    }
    checks.push(hint ? { name, ok: false, hint } : { name, ok: true });
  };

  await check('user_auth', async () => {
    const openId = await userOpenId(lark, config.app_id);
    if (openId !== config.open_id) return `当前授权的用户 ${openId} 和配置里的 ${config.open_id} 不是同一个人`;
  });
  await check('tables', async () => {
    const r = await inspectBase(lark.user, config.base_token, ctx.template);
    removable = retiredNames(r, ctx.template);
    const problems = [...missingNames(r, ctx.template).map((n) => `缺 ${n}`), ...r.conflicts];
    if (problems.length) return `${problems.join('；')}。处理类型冲突后执行 butler init --create 补齐，不会另建表格`;
    const stale = Object.entries(r.tables).some(([key, t]) => t.table_id !== config.tables[key].table_id
      || Object.entries(t.fields).some(([f, id]) => id !== config.tables[key].fields[f]));
    if (stale) return '表或列被删掉重建过，和本机记录对不上。执行 butler init --create 刷新，不会另建表格';
  });
  await check('bot_write_base', async () => {
    const { runs } = createTables(lark.bot, config, ctx.template, ctx.withWriteLock);
    let recordId;
    try {
      recordId = await runs.create({ run_id: 'init-check' });
    } catch (e) {
      if (e.code !== ErrorCode.AUTH_REQUIRED) throw e;
      return `请在表格右上角「…」里添加文档应用「管家」，再执行一次 init（${e.message}）`;
    }
    await runs.remove(recordId);
  });
  await check('p2p_chat', () => (config.p2p_chat_id ? undefined : '还不知道管家单聊是哪个，请在管家单聊里执行一次 init'));
  await check('backstage', async () => {
    if (!config.backstage_chat_id) return '还没有管家后台群，执行 butler init --backstage';
    const { private: ok } = await chatPrivacy(lark.bot, config.backstage_chat_id, { openId: config.open_id, appId: config.app_id });
    if (!ok) return `「${BACKSTAGE_NAME}」里应当只有你和管家，请检查群成员`;
  });
  return { checks, removable };
}

export async function run(ctx, positionals, flags) {
  checkFlags(flags, ['app-id', 'create', 'bind', 'backstage', 'tidy']);
  for (const name of ['app-id', 'bind']) {
    if (flags[name] !== undefined) requireFlag(flags, name);
  }
  for (const name of ['create', 'backstage', 'tidy']) {
    if (flags[name] !== undefined && flags[name] !== 'true') throw new ButlerError(ErrorCode.INVALID_ARGS, `--${name} 不带取值，收到：${flags[name]}`);
  }
  if ([flags.create, flags.bind, flags.tidy].filter((v) => v !== undefined).length > 1) {
    throw new ButlerError(ErrorCode.INVALID_ARGS, '--create、--bind、--tidy 只能选一个');
  }
  const old = readConfig(ctx.home);
  const appId = flags['app-id'] ?? old?.app_id;

  let result = { action: 'checked', url: old?.url ?? null, added: [], conflicts: [] };
  if (flags.create || flags.bind !== undefined) {
    if (!appId) throw new ButlerError(ErrorCode.INVALID_ARGS, '首次初始化要带 --app-id <管家应用的 App ID>');
    if (!/^cli_\w+$/.test(appId)) throw new ButlerError(ErrorCode.INVALID_ARGS, `App ID 要以 cli_ 开头，收到：${appId}`);
    result = await provision(ctx, ctx.createLark(appId), appId, flags.bind);
    if (result.action === 'conflict') return { ...output(result), checks: [] };
  } else if (!old || configProblems(old, ctx.template).length) {
    requireConfig(ctx.home, ctx.template);
  } else if (appId !== old.app_id) {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `本机已绑定应用 ${old.app_id}。要换成 ${appId}，请同时带 --bind <表格链接>`);
  }

  const lark = ctx.createLark(appId);
  if (flags.tidy) {
    result = await tidy(ctx, lark);
    if (result.action === 'conflict') return { ...output(result), checks: [] };
  }
  const p2p = currentP2p(ctx.env, appId);
  if (p2p && p2p !== readConfig(ctx.home).p2p_chat_id) {
    await ctx.withWriteLock(() => writeConfig(ctx.home, { ...readConfig(ctx.home), p2p_chat_id: p2p }));
  }
  if (flags.backstage) await ensureBackstage(ctx, lark);
  return { ...output(result), ...await selfCheck(ctx, lark, readConfig(ctx.home)) };
}

const output = ({ url, action, added, conflicts, groups, deleted, viewErrors = [] }) => ({
  url, action, added, conflicts, ...(groups && { groups, deleted }), ...(viewErrors.length && { view_errors: viewErrors }),
});
