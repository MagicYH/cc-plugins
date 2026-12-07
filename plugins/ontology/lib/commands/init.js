import { existsSync } from 'node:fs';
import { readConfig, writeJson, loadExampleSchema, loadSchema, DEFAULT_THRESHOLD } from '../config.js';
import { provision } from '../provision.js';

/** 建表或补表，并写回配置。init 和 provision 共用。 */
export async function apply(ctx, { schema, templates }, { bindTo, name, url, previous }) {
  const result = await provision(ctx.run, schema, templates, { bindTo, name, url });
  writeJson(ctx.configPath, {
    base_token: result.base_token,
    url: result.url,
    auto_accept_threshold: previous?.auto_accept_threshold ?? DEFAULT_THRESHOLD,
    types: result.types,
    system: result.system,
  });
  return {
    base_token: result.base_token,
    url: result.url,
    config_path: ctx.configPath,
    tables: Object.fromEntries(Object.entries(result.types).map(([t, v]) => [t, v.table_id])),
    created: result.created,
  };
}

/** init [--bind <链接或token>] [--name <名称>] */
export async function run(ctx, _positionals, flags) {
  const schemaCreated = !existsSync(ctx.schemaPath);
  if (schemaCreated) writeJson(ctx.schemaPath, loadExampleSchema());
  const loaded = loadSchema(ctx.schemaPath, ctx.system);
  const previous = readConfig(ctx.configPath);
  const bindTo = flags.bind ?? previous?.base_token ?? null;
  const action = flags.bind ? 'bound' : previous?.base_token ? 'reused' : 'created';
  const url = flags.bind ? null : previous?.url ?? null;
  const out = await apply(ctx, loaded, { bindTo, name: flags.name, url, previous });
  return { action, schema_path: ctx.schemaPath, schema_created: schemaCreated, ...out };
}
