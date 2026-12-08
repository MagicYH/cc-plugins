import { readJsonInput } from '../args.js';
import { logQuestion } from '../questions.js';

/** log-question --json '{question, path, result, gap, objects}'：写一条问题记录。 */
export async function run(ctx, _positionals, flags) {
  return logQuestion(ctx, readJsonInput(flags, '问题记录'));
}
