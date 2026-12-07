import { stepsOf } from '../schema.js';

/** schema：输出 schema 和每个类型上可走的步，供 Claude 提取和查询前读取。 */
export async function run(ctx) {
  const steps = Object.fromEntries(Object.keys(ctx.schema.types).map((t) => [
    t, stepsOf(ctx.schema, t).map((s) => ({ step: s.step, direction: s.direction, target: s.target })),
  ]));
  return { schema_path: ctx.schemaPath, schema: ctx.schema, steps };
}
