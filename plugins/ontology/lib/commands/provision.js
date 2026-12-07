import { apply } from './init.js';

/** provision：schema 改过后在已绑定的表格里补建表和字段。 */
export async function run(ctx) {
  return apply(ctx, ctx, { bindTo: ctx.config.base_token, url: ctx.config.url, previous: ctx.config });
}
