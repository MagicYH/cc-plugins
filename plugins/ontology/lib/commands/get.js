import { requirePositional } from '../args.js';
import { createTable } from '../table.js';
import { readRow } from '../objects.js';

/** get <oid> [--provenance] */
export async function run(ctx, positionals, flags) {
  const oid = requirePositional(positionals, 0, 'oid');
  const { type, row, object, merged_from } = await ctx.store.findByOid(oid);
  const { record_id: _recordId, ...rest } = object;
  const out = { ...rest, type_name: ctx.schema.types[type].name, links: await ctx.store.linksOf(type, row) };
  if (merged_from.length) out.merged_from = merged_from;
  if (flags.provenance) {
    const def = ctx.templates.system.provenance.fields;
    const table = createTable(ctx.run, ctx.config.base_token, ctx.config.system.provenance);
    out.provenance = (await table.findBy('oid', object.oid)).map((r) => readRow(def, r));
  }
  return out;
}
