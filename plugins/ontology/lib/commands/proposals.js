import { listProposals } from '../review.js';

/** proposals：列出待处理的 schema 提案。 */
export async function run(ctx) {
  const proposals = await listProposals(ctx.store);
  return { total: proposals.length, proposals };
}
