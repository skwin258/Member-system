import { timingSafeEqual } from "node:crypto";

const PRICE = 1000;
export const BC_ARTICLE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bc_article_unlocks (
    user_id INTEGER NOT NULL,
    article_id TEXT NOT NULL,
    edition_day TEXT NOT NULL,
    cost INTEGER NOT NULL CHECK (cost IN (0, 1000)),
    PRIMARY KEY (user_id, article_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bc_article_one_free_per_edition
    ON bc_article_unlocks(user_id, edition_day) WHERE cost = 0`,
  `CREATE TRIGGER IF NOT EXISTS bc_article_charge
    AFTER INSERT ON bc_article_unlocks WHEN NEW.cost > 0 BEGIN
    UPDATE users SET s_balance = COALESCE(s_balance, 0) - NEW.cost
      WHERE id = NEW.user_id AND COALESCE(s_balance, 0) >= NEW.cost;
    SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'bc_article_insufficient_balance') END;
    INSERT INTO wallet_logs (created_at, user_id, account, category, action, status, delta_s, note)
      SELECT datetime('now'), id, username, 'content', 'bc_article_unlock', 'success',
        -NEW.cost, NEW.article_id FROM users WHERE id = NEW.user_id;
  END`,
];

export function hasBcMemberKey(request, env) {
  const key = Buffer.from(env.BC_MEMBER_KEY || "");
  const provided = Buffer.from(request.headers.get("x-bc-member-key") || "");
  return key.length >= 32 && key.length === provided.length && timingSafeEqual(key, provided);
}

export async function handleBcArticleAccess({ request, db, env, requireUser, json }) {
  const respond = (data, status = 200) => json(data, { status, headers: { "Cache-Control": "private, no-store" } });
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  if (!hasBcMemberKey(request, env)) return respond({ error: "Forbidden" }, 403);
  const session = await requireUser();
  if (!session) return respond({ error: "請先登入會員。" }, 401);
  const body = await request.json().catch(() => null);
  const { articleId, day, action } = body || {};
  if (typeof articleId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(articleId)
    || typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)
    || !["status", "free", "paid"].includes(action)) {
    return respond({ error: "解鎖資料格式有誤。" }, 400);
  }
  const userId = Number(session.user_id);
  const status = db.prepare(`SELECT COALESCE(s_balance, 0) AS balance,
      EXISTS(SELECT 1 FROM bc_article_unlocks WHERE user_id = users.id AND article_id = ?) AS unlocked,
      EXISTS(SELECT 1 FROM bc_article_unlocks WHERE user_id = users.id AND edition_day = ? AND cost = 0) AS used_free
    FROM users WHERE id = ?`).bind(articleId, day, userId);

  let state;
  if (action === "status") state = await status.first();
  else {
    const cost = action === "paid" ? PRICE : 0;
    const insert = db.prepare(`INSERT INTO bc_article_unlocks(user_id, article_id, edition_day, cost)
      SELECT id, ?, ?, ? FROM users WHERE id = ? AND COALESCE(s_balance, 0) >= ?
        AND EXISTS(SELECT 1 FROM bc_article_unlocks WHERE user_id = users.id AND edition_day = ? AND cost = 0) = ?
      ON CONFLICT DO NOTHING`).bind(articleId, day, cost, userId, cost, day, Number(action === "paid"));
    const [, read] = await db.batch([insert, status]);
    state = read.results[0];
  }
  if (!state) return respond({ error: "請先登入會員。" }, 401);
  if (action !== "status" && !state.unlocked) {
    if (action === "paid" && state.used_free && state.balance < PRICE) {
      return respond({ error: "S 幣不足，解鎖需要 1,000 S 幣。" }, 422);
    }
    return respond({ error: "解鎖資格已更新，請重新確認。" }, 409);
  }
  return respond({ unlocked: Boolean(state.unlocked), balance: state.balance, cost: !state.unlocked && state.used_free ? PRICE : 0 });
}
