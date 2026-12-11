const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SUPABASE_URL = 'https://pcipeliwgjaejvkbyaln.supabase.co';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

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

  try {
    const userId = await getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Please sign in' });

    const body = req.body || {};
    const text = (body.message || body.chatInput || body.prompt || '').trim();
    const category = body.category || 'default';
    if (!text) return res.status(400).json({ error: 'Empty message' });

    const sessionId = body.sessionId
      ? `${userId}:${String(body.sessionId).replace(`${userId}:`, '')}`
      : `${userId}:${Date.now()}`;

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

    await pool.query(
      `INSERT INTO compactium_chats (session_id, user_id, title, category, msg_count, updated_at)
       VALUES ($1, $2, $3, $4, 1, NOW())
       ON CONFLICT (session_id) DO UPDATE
       SET msg_count = COALESCE(compactium_chats.msg_count, 0) + 1, updated_at = NOW()`,
      [sessionId, userId, text.slice(0, 60), category]
    );

    await pool.query(
      'INSERT INTO n8n_chat_histories (session_id, message) VALUES ($1, $2), ($1, $3)',
      [
        sessionId,
        JSON.stringify({ type: 'human', data: { content: text } }),
        JSON.stringify({ type: 'ai', data: { content: reply } })
      ]
    );

    return res.status(200).json({ reply, output: reply, sessionId });
  } catch (err) {
    console.error('Chat API error:', err);
    return res.status(500).json({ error: err.message });
  }
};
