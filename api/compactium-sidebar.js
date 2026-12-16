const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SUPABASE_URL = 'https://pcipeliwgjaejvkbyaln.supabase.co';

async function getUserId(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || !process.env.SUPABASE_PUBLISHABLE_KEY) return null;

  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: process.env.SUPABASE_PUBLISHABLE_KEY
    }
  });
  if (!r.ok) return null;
  const user = await r.json();
  return user.id || null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action, sessionId, title, newTitle } = req.body || {};

  try {
    const userId = await getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Please sign in' });

        if (action === 'list') {
      const { rows } = await pool.query(
        "SELECT session_id, title, COALESCE(category, 'default') AS category, updated_at FROM compactium_chats WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50",
        [userId]
      );
      const planRes = await pool.query(
        'SELECT plan, expires_at FROM user_plans WHERE user_id = $1',
        [userId]
      );
      let plan = 'free';
      let inGracePeriod = false;
      if (planRes.rows.length && planRes.rows[0].plan === 'paid') {
        const exp = planRes.rows[0].expires_at ? new Date(planRes.rows[0].expires_at) : null;
        if (!exp || new Date() <= exp) {
          plan = 'paid';
        } else if (new Date() <= new Date(exp.getTime() + 7 * 24 * 60 * 60 * 1000)) {
          plan = 'paid';
          inGracePeriod = true;
        }
      }
      return res.status(200).json({ chats: rows, plan, inGracePeriod });
    }


    if (action === 'messages') {
      const owned = await pool.query(
        'SELECT 1 FROM compactium_chats WHERE session_id = $1 AND user_id = $2',
        [sessionId, userId]
      );
      if (!owned.rowCount) return res.status(404).json({ error: 'Chat not found' });

      const { rows } = await pool.query(
        'SELECT message FROM n8n_chat_histories WHERE session_id = $1 ORDER BY id ASC',
        [sessionId]
      );
      return res.status(200).json(rows);
    }

    if (action === 'rename') {
      const updatedTitle = title || newTitle;
      await pool.query(
        'UPDATE compactium_chats SET title = $1, updated_at = NOW() WHERE session_id = $2 AND user_id = $3',
        [updatedTitle, sessionId, userId]
      );
      return res.status(200).json({ success: true });
    }

    if (action === 'delete') {
      const del = await pool.query(
        'DELETE FROM compactium_chats WHERE session_id = $1 AND user_id = $2',
        [sessionId, userId]
      );
      if (del.rowCount) {
        await pool.query('DELETE FROM n8n_chat_histories WHERE session_id = $1', [sessionId]);
      }
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ error: 'Invalid action' });
  } catch (err) {
    console.error('Sidebar API error:', err);
    return res.status(500).json({ error: err.message });
  }
};
