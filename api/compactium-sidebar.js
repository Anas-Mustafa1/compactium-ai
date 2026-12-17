const crypto = require('crypto'); 
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SUPABASE_URL = 'https://pcipeliwgjaejvkbyaln.supabase.co';
const ADMIN_USER_ID = '2941b2c3-df6f-4d8c-aa57-ac8330411271';

async function getUser(req) {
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
  return user.id ? { id: user.id, email: (user.email || '').toLowerCase() } : null;
}
 module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action, sessionId, title, newTitle } = req.body || {};

    const { action, sessionId, title, newTitle, shareId, shareMode } = req.body || {};

  try {
    if (action === 'public_chat') {
      if (!shareId) return res.status(400).json({ error: 'Missing shareId' });
      const chatRes = await pool.query(
        "SELECT session_id, title, COALESCE(category, 'default') AS category, COALESCE(share_mode, 'read') AS share_mode FROM compactium_chats WHERE share_id = $1",
        [String(shareId).trim()]
      );
      if (!chatRes.rowCount) return res.status(404).json({ error: 'Shared chat not found' });
      const chat = chatRes.rows[0];
      const msgRes = await pool.query(
        'SELECT message FROM n8n_chat_histories WHERE session_id = $1 ORDER BY id ASC',
        [chat.session_id]
      );
      return res.status(200).json({
        title: chat.title,
        category: chat.category,
        shareMode: chat.share_mode,
        sessionId: chat.share_id,
        rows: msgRes.rows
      });
    } 
    const authUser = await getUser(req);
    if (!authUser) return res.status(401).json({ error: 'Please sign in' }); 
    const userId = authUser.id;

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
      const priceRes = await pool.query (
  'SELECT custom_price FROM price_overrides WHERE LOWER(email) = $1',
  [authUser.email]
);
const customPrice = priceRes.rows.length ? Number(priceRes.rows[0].custom_price) : 5;
const isAdmin = userId === ADMIN_USER_ID;

return res.status(200).json({ chats: rows, plan, inGracePeriod, customPrice, isAdmin });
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

        if (action === 'list_prices') {
      if (userId !== ADMIN_USER_ID) return res.status(403).json({ error: 'Admin only' });
      const { rows } = await pool.query(
        'SELECT email, custom_price, updated_at FROM price_overrides ORDER BY updated_at DESC'
      );
      return res.status(200).json({ overrides: rows });
    }

    if (action === 'set_price') {
      if (userId !== ADMIN_USER_ID) return res.status(403).json({ error: 'Admin only' });
      const targetEmail = String(req.body.email || '').trim().toLowerCase();
      const newPrice = Number(req.body.price);
      if (!targetEmail || Number.isNaN(newPrice) || newPrice < 0) {
        return res.status(400).json({ error: 'Invalid email or price' });
      }
      await pool.query(
        `INSERT INTO price_overrides (email, custom_price, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (email) DO UPDATE SET custom_price = $2, updated_at = NOW()`,
        [targetEmail, newPrice]
      );
      return res.status(200).json({ success: true });
    }
        if (action === 'share') {
      const planRes = await pool.query(
        'SELECT plan, expires_at FROM user_plans WHERE user_id = $1',
        [userId]
      );
      let isPaid = false;
      if (planRes.rows.length && planRes.rows[0].plan === 'paid') {
        const exp = planRes.rows[0].expires_at ? new Date(planRes.rows[0].expires_at) : null;
        if (!exp || new Date() <= new Date(exp.getTime() + 7 * 24 * 60 * 60 * 1000)) {
          isPaid = true;
        }
      }
      if (!isPaid) return res.status(403).json({ error: 'Chat sharing requires the Paid Plan ($5/mo)' });

      const mode = shareMode === 'edit' ? 'edit' : 'read';
      const existing = await pool.query(
        'SELECT share_id FROM compactium_chats WHERE session_id = $1 AND user_id = $2',
        [sessionId, userId]
      );
      if (!existing.rowCount) return res.status(404).json({ error: 'Chat not found' });

      const code = existing.rows[0].share_id || crypto.randomBytes(8).toString('hex');
      await pool.query(
        'UPDATE compactium_chats SET share_id = $1, share_mode = $2 WHERE session_id = $3 AND user_id = $4',
        [code, mode, sessionId, userId]
      );
      return res.status(200).json({ shareId: code, shareMode: mode });
    }
     return res.status(400).json({ error: 'Invalid action' });
  } catch (err) {
    console.error('Sidebar API error:', err);
    return res.status(500).json({ error: err.message });
  }
};
