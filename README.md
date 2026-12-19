# Kripto signal paneli

Shaxsiy foydalanish uchun kripto bashorat paneli: eng yirik 50 ta tanga, 90 kunlik soatlik tarixda o'qitiladigan model, DeepSeek yangiliklar tahlili.

- `public/index.html` — sayt (brauzerda CoinGecko va alternative.me ma'lumotlarini o'zi oladi, modelni o'zi o'qitadi).
- `src/worker.js` — Cloudflare Worker: saytni beradi va `/api/ai` orqali yangiliklarni (RSS) DeepSeek'ga baholatadi.

## Sozlash
Cloudflare → Workers & Pages → kripto-signal → Settings → Variables and Secrets:
- `DEEPSEEK_API_KEY` (Secret) — DeepSeek API kaliti.
- `DEEPSEEK_MODEL` (ixtiyoriy) — standart: `deepseek-v4-flash`.

Tekshirish: `/api/health` → `"ai": true` bo'lsa, kalit ulangan.
