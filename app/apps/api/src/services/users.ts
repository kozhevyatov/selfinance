import type { DB } from '../db';
import { badRequest, notFound, nowIso } from '../lib/util';
import { recomputeRule } from './recurring';

/** Физическое удаление пользователя и его данных, без удаления чужих общих бюджетов. */
export async function deleteUser(db: DB, userId: string) {
  await db.transaction().execute(async (trx) => {
    const user = await trx.selectFrom('users').select('id').where('id', '=', userId).executeTakeFirst();
    if (!user) throw notFound('Пользователь не найден');

    const budgets = await trx.selectFrom('budgets').selectAll().where((eb) => eb.or([
      eb('created_by', '=', userId),
      eb('id', 'in', eb.selectFrom('budget_members').select('budget_id').where('user_id', '=', userId)),
    ])).execute();
    const removed: string[] = [];
    for (const budget of budgets) {
      const others = await trx.selectFrom('budget_members').selectAll().where('budget_id', '=', budget.id)
        .where('user_id', '!=', userId).orderBy('joined_at').orderBy('user_id').execute();
      if ((budget.type === 'personal' && budget.created_by === userId) || (budget.type === 'shared' && !others.length)) {
        removed.push(budget.id);
        continue;
      }
      if (budget.type !== 'shared') continue;
      const owner = others.find((m) => m.role === 'owner');
      if (!owner) throw badRequest('Перед удалением передайте права владельца общих бюджетов другим участникам');
      if (budget.created_by === userId) {
        await trx.updateTable('budgets').set({ created_by: owner.user_id, updated_at: nowIso() }).where('id', '=', budget.id).execute();
      }
    }

    // Удаляем также мягко удалённые записи. Связанные записи в общих бюджетах
    // сохраняем, если они принадлежат другим пользователям.
    const txs = trx.selectFrom('transactions').select('id').where((eb) => eb.or([
      eb('created_by', '=', userId), ...(removed.length ? [eb('budget_id', 'in', removed)] : []),
    ]));
    const plans = trx.selectFrom('planned').select('id').where((eb) => eb.or([
      eb('created_by', '=', userId), ...(removed.length ? [eb('budget_id', 'in', removed)] : []),
    ]));
    const affectedRules = await trx.selectFrom('transactions').select('recurring_id').distinct()
      .where('id', 'in', txs).where('recurring_id', 'is not', null).execute();
    await trx.updateTable('planned').set({ transaction_id: null, status: 'active', done_at: null, updated_at: nowIso() })
      .where('transaction_id', 'in', txs).execute();
    await trx.updateTable('transactions').set({ planned_id: null }).where('planned_id', 'in', plans).execute();
    // Оставшаяся половина чужого перевода становится обычной корректировкой баланса.
    if (removed.length) {
      const groups = await trx.selectFrom('transactions').select('transfer_group_id').distinct()
        .where('budget_id', 'in', removed).where('transfer_group_id', 'is not', null).execute();
      for (const { transfer_group_id } of groups) {
        await trx.updateTable('transactions').set({ transfer_group_id: null })
          .where('transfer_group_id', '=', transfer_group_id).where('budget_id', 'not in', removed).execute();
      }
    }
    await trx.deleteFrom('transactions').where((eb) => eb.or([
      eb('created_by', '=', userId), ...(removed.length ? [eb('budget_id', 'in', removed)] : []),
    ])).execute();
    await trx.deleteFrom('planned').where((eb) => eb.or([
      eb('created_by', '=', userId), ...(removed.length ? [eb('budget_id', 'in', removed)] : []),
    ])).execute();

    if (removed.length) {
      await trx.deleteFrom('recurring_skips').where('recurring_id', 'in', trx.selectFrom('recurring').select('id').where('budget_id', 'in', removed)).execute();
      for (const table of ['recurring', 'limits', 'accounts', 'categories', 'budget_invites', 'budget_members'] as const) {
        await trx.deleteFrom(table).where('budget_id', 'in', removed).execute();
      }
      await trx.deleteFrom('budgets').where('id', 'in', removed).execute();
    }
    for (const { recurring_id } of affectedRules) await recomputeRule(trx, recurring_id);
    await trx.deleteFrom('budget_members').where('user_id', '=', userId).execute();
    await trx.deleteFrom('budget_invites').where((eb) => eb.or([
      eb('created_by', '=', userId), eb('used_by', '=', userId), eb('user_id', '=', userId),
    ])).execute();
    await trx.deleteFrom('invites').where((eb) => eb.or([eb('created_by', '=', userId), eb('used_by', '=', userId)])).execute();
    await trx.deleteFrom('refresh_tokens').where('user_id', '=', userId).execute();
    await trx.deleteFrom('users').where('id', '=', userId).execute();
  });
}
