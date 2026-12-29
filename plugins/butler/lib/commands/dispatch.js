// dispatch <编号>：给管家待办定办事群并开工。

import { checkFlags, requireFlag, requirePositional, textFlag } from '../args.js';
import { dispatch } from '../dispatch.js';

export async function run(ctx, positionals, flags) {
  checkFlags(flags, ['to', 'new', 'purpose', 'here']);
  for (const name of ['to', 'new', 'purpose']) if (flags[name] !== undefined) requireFlag(flags, name);
  return dispatch(ctx, requirePositional(positionals, 0, '编号'), {
    to: flags.to, name: textFlag(flags, 'new')?.trim(), purpose: textFlag(flags, 'purpose')?.trim(), here: flags.here === 'true',
  });
}
