const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SUPABASE_URL = 'https://pcipeliwgjaejvkbyaln.supabase.co';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const GRACE_PERIOD_DAYS = 7; // Change to 2 later!

const PLAN_LIMITS = {
  free: { default: 25, quick: 10, deep: 100 },
  paid: { default: 100, quick: 25, deep: 200 }
};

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

async function getUserPlan(userId) {
  const { rows } = await pool.query(
    'SELECT plan, expires_at FROM user_plans WHERE user_id = $1',
    [userId]
  );
  if (!rows.length) return { plan: 'free', inGracePeriod: false };
  const { plan, expires_at } = rows[0];

  if (plan === 'paid') {
    if (!expires_at) return { plan: 'paid', inGracePeriod: false };
    const now = new Date();
    const exp = new Date(expires_at);
    const graceEnd = new Date(exp.getTime() + GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);

    if (now <= exp) return { plan: 'paid', inGracePeriod: false };
    if (now <= graceEnd) return { plan: 'paid', inGracePeriod: true };
  }
  return { plan: 'free', inGracePeriod: false };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
        const userId = await getUserId(req);
    if (!userId) {
      const forwarded = req.headers['x-forwarded-for'] || '';
      const guestIp = (Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0]).trim() || 'unknown';
      const guestSessionId = `guest:${guestIp}`;

      const guestCountRes = await pool.query (
        "SELECT COUNT(*)::int AS cnt FROM n8n_chat_histories WHERE session_id = $1 AND message->>'type' = 'human'",
        [guestSessionId]
      );
      if ((guestCountRes.rows[0]?.cnt || 0) >= 2) {
        return res.status(401).json({ error: 'GUEST_LIMIT_REACHED' });
      }
    }

    const body = req.body || {};
    const text = (body.message || body.chatInput || body.prompt || '').trim();
    const rawCat = body.category || body.mode || 'default';
    const category = ['default', 'quick', 'deep'].includes(rawCat) ? rawCat : 'default';
    if (!text) return res.status(400).json({ error: 'Empty message' });

            let sessionId = body.sessionId
      ? `${userId}:${String(body.sessionId).replace(`${userId}:`, '')}`
      : `${userId}:${Date.now()}`;

    if (userId && body.shareId) {
      const shared = await pool.query(
        "SELECT session_id FROM compactium_chats WHERE share_id = $1 AND share_mode = 'edit'",
        [String(body.shareId).trim()]
      );
      if (!shared.rowCount) {
        return res.status(403).json({ error: 'This shared chat is view-only.' });
      }
      sessionId = shared.rows[0].session_id;
    }

    let plan = 'free';
    let inGracePeriod = false;
    let maxLimit = 2;

    if (userId) {
      const planInfo = await getUserPlan(userId);
      plan = planInfo.plan;
      inGracePeriod = planInfo.inGracePeriod;
      maxLimit = PLAN_LIMITS[plan][category];

      const countRes = await pool.query(
        'SELECT COALESCE(msg_count, 0) AS count FROM compactium_chats WHERE session_id = $1 AND user_id = $2',
        [sessionId, userId]
      );
      const currentCount = countRes.rows.length ? Number(countRes.rows[0].count) : 0;

      if (currentCount >= maxLimit) {
        return res.status(403).json({
          error: `You reached your ${plan.toUpperCase()} limit (${maxLimit} messages) for this chat.`
        });
      }
    } else {
      const forwarded = req.headers['x-forwarded-for'] || '';
      const guestIp = (Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0]).trim() || 'unknown';
      sessionId = `guest:${guestIp}`;
    }

    const historyRes = await pool.query(
      
      'SELECT message FROM n8n_chat_histories WHERE session_id = $1 ORDER BY id ASC LIMIT 20',
      [sessionId]
    );
    const messages = historyRes.rows
      .map((r) => {
        const m = r.message || {};
        const role = m.type === 'human' ? 'user' : 'assistant';
        const content = (m.data && m.data.content) || m.content || '';
        return content ? { role, content } : null;
      })
      .filter(Boolean);
    messages.push({ role: 'user', content: text });

    const aiRes = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({ model: 'openai/gpt-oss-120b', messages, tool_choice: 'none' })
    });
    const aiData = await aiRes.json();
    if (!aiRes.ok) return res.status(502).json({ error: aiData.error?.message || 'Groq error' });

    const reply = aiData.choices?.[0]?.message?.content || '';

    if (userId) {
      if (body.shareId) {
        await pool.query (
          'UPDATE compactium_chats SET msg_count = COALESCE(msg_count, 0) + 1, updated_at = NOW() WHERE session_id = $1',
          [sessionId]
        );
      } else {
        await pool.query (
          `INSERT INTO compactium_chats (session_id, user_id, title, category, msg_count, updated_at)
           VALUES ($1, $2, $3, $4, 1, NOW())
           ON CONFLICT (session_id) DO UPDATE
           SET msg_count = COALESCE(compactium_chats.msg_count, 0) + 1, updated_at = NOW()`,
          [sessionId, userId, text.slice(0, 60), category]
        );
      }
    }

    await pool.query (
      'INSERT INTO n8n_chat_histories (session_id, message) VALUES ($1, $2), ($1, $3)',
      [
        sessionId,
        JSON.stringify({ type: 'human', data: { content: text } }),
        JSON.stringify({ type: 'ai', data: { content: reply } })
      ]
    );

    return res.status(200).json({ reply, output: reply, sessionId, plan, limit: maxLimit, inGracePeriod });
  } catch (err) {
    console.error('Chat API error:', err);
    return res.status(500).json({ error: err.message });
  }
};
