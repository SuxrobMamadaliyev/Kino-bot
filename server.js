require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const connectDB = require('./db');
const bot = require('./bot');
const { startKeepAlive } = require('./keepAlive');

const PORT = process.env.PORT || 3000;
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');

// Webhook manzilida endi BOT_TOKEN ochiq turmaydi (avval token URL va loglarda ko'rinardi).
// Buning o'rniga tokendan hosil qilingan maxfiy kalit ishlatiladi va Telegram uni
// har bir so'rovda "X-Telegram-Bot-Api-Secret-Token" sarlavhasida yuboradi.
const WEBHOOK_SECRET = crypto.createHash('sha256').update(String(process.env.BOT_TOKEN)).digest('hex');
const WEBHOOK_PATH = '/telegram-webhook';

const app = express();
app.use(express.json());

// Render uxlab qolmasligi va monitoring uchun oddiy "ping" endpoint
app.get('/ping', (req, res) => {
  res.status(200).send('pong');
});

app.get('/', (req, res) => {
  res.status(200).send('🎬 Kino Kodlari Bot ishlamoqda.');
});

let pollingMode = false;

async function start() {
  await connectDB();

  if (!RENDER_EXTERNAL_URL) {
    console.warn(
      '⚠️ RENDER_EXTERNAL_URL berilmagan. Webhook o\'rnatilmaydi, polling rejimida ishga tushiriladi (faqat lokal test uchun).'
    );

    app.listen(PORT, () => console.log(`🚀 Server ${PORT} portda ishga tushdi`));

    // MUHIM: bot.launch() polling rejimida bot to'xtaguncha tugamaydi.
    // Avval "await bot.launch()" yozilgani uchun undan keyingi kod (app.listen) hech qachon ishlamasdi.
    pollingMode = true;
    bot
      .launch(() => console.log('🤖 Bot polling rejimida ishga tushdi (lokal).'))
      .catch((err) => {
        console.error('❌ Polling xatosi:', err);
        process.exit(1);
      });
    return;
  }

  // Telegramdan keladigan update'larni qabul qilish (secret token tekshiriladi)
  app.use(bot.webhookCallback(WEBHOOK_PATH, { secretToken: WEBHOOK_SECRET }));

  // Avval server tinglay boshlaydi, keyin webhook o'rnatiladi —
  // shunda Telegram yuborgan birinchi update'lar yo'qolmaydi.
  app.listen(PORT, async () => {
    console.log(`🚀 Server ${PORT} portda ishga tushdi`);
    try {
      await bot.telegram.setWebhook(`${RENDER_EXTERNAL_URL}${WEBHOOK_PATH}`, {
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query', 'my_chat_member'],
      });
      console.log(`✅ Webhook o'rnatildi: ${RENDER_EXTERNAL_URL}${WEBHOOK_PATH}`);
    } catch (err) {
      console.error('❌ Webhook o\'rnatishda xato:', err.message);
      process.exit(1);
    }
    startKeepAlive();
  });
}

start().catch((err) => {
  console.error('❌ Server ishga tushishda xato:', err);
  process.exit(1);
});

// Webhook rejimida bot.launch() chaqirilmagan, bot.stop() esa "Bot is not running!" xatosini otardi
function shutdown(signal) {
  if (pollingMode) {
    try {
      bot.stop(signal);
    } catch (e) {
      /* allaqachon to'xtagan */
    }
  }
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// Kutilmagan xatolar serverni jimgina o'ldirmasin
process.on('unhandledRejection', (err) => console.error('❌ unhandledRejection:', err));
