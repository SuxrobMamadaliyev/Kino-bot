const { Telegraf, Markup } = require('telegraf');

const Movie = require('./Movie');
const User = require('./User');
const { getSettings } = require('./settingsHelper');
const { checkSubscription } = require('./checkSubscription');

const BOT_TOKEN = process.env.BOT_TOKEN;
// Bir nechta admin: ADMIN_ID ni vergul bilan ajratib yozing, masalan: ADMIN_ID=123456789,987654321
const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
    .split(/[\s,;]+/)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
);

if (!BOT_TOKEN) throw new Error('BOT_TOKEN environment variable topilmadi');
if (ADMIN_IDS.size === 0) throw new Error('ADMIN_ID environment variable topilmadi (bir nechta bo\'lsa vergul bilan ajrating)');

// handlerTimeout: Infinity — uzoq ishlaydigan handlerlar (masalan, reklama) 90 soniyada uzilib qolmasin
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: Infinity });

// ---------------------------------------------------------------------------
// Yordamchi funksiyalar
// ---------------------------------------------------------------------------

// HTML parse_mode uchun matnni xavfsiz qilish.
// (Avval Markdown ishlatilgan edi: kod yoki izohda "_" yoki "*" bo'lsa,
// Telegram "can't parse entities" xatosini qaytarib, xabar umuman chiqmasdi.)
function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Eskirgan callback query (masalan, server qayta ishga tushgandan keyin)
// xato bermasligi uchun
async function answerCb(ctx, text) {
  try {
    await ctx.answerCbQuery(text);
  } catch (e) {
    /* query too old — e'tiborsiz qoldiramiz */
  }
}

// Xabarni tahrirlash, bo'lmasa yangi xabar yuborish.
// "message is not modified" xatosida qayta yubormaydi (ikki marta bosilganda dublikat chiqmasin).
async function editOrReply(ctx, text, extra = {}) {
  try {
    await ctx.editMessageText(text, extra);
  } catch (e) {
    if (e.description && e.description.includes('message is not modified')) return;
    await ctx.reply(text, extra);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isPrivate = (ctx) => ctx.chat && ctx.chat.type === 'private';

// ---------------------------------------------------------------------------
// Admin uchun oddiy holat-mashinasi (state machine).
// Har bir admin uchun alohida holat saqlanadi, shunda 2 ta admin bir vaqtda
// ishlasa ham bir-birining jarayoniga (kino qo'shish, reklama va h.k.) xalaqit bermaydi.
// ---------------------------------------------------------------------------
const adminStates = new Map(); // adminId -> { mode, temp }

function getAdminState(userId) {
  let st = adminStates.get(userId);
  if (!st) {
    st = { mode: null, temp: {} };
    adminStates.set(userId, st);
  }
  return st;
}

let broadcastRunning = false;

function resetAdminState(ctx) {
  const st = getAdminState(ctx.from.id);
  st.mode = null;
  st.temp = {};
}

function isAdmin(ctx) {
  return Boolean(ctx.from && ADMIN_IDS.has(ctx.from.id));
}

// Har bir update uchun ctx.adminState — shu adminning o'z holati
bot.use((ctx, next) => {
  if (isAdmin(ctx)) {
    Object.defineProperty(ctx, 'adminState', {
      get: () => getAdminState(ctx.from.id),
      configurable: true,
    });
  }
  return next();
});

// ---------------------------------------------------------------------------
// Global xato ushlagich.
// Busiz webhook rejimida xato bo'lsa Telegram shu update'ni qayta-qayta yuboradi.
// ---------------------------------------------------------------------------
bot.catch((err, ctx) => {
  console.error(`❌ Bot xatosi (update ${ctx.update && ctx.update.update_id}):`, err);
});

// Bot faqat shaxsiy chatda ishlaydi. Majburiy guruhga admin qilib qo'shilganda
// guruhdagi har bir xabarga "kino topilmadi" deb javob bermasligi uchun.
bot.use(async (ctx, next) => {
  if (ctx.chat && ctx.chat.type !== 'private') return;
  return next();
});

// ---------------------------------------------------------------------------
// Foydalanuvchini bazaga yozish / yangilash
// ---------------------------------------------------------------------------
async function upsertUser(telegramId) {
  await User.updateOne(
    { telegramId },
    { $setOnInsert: { joinedAt: new Date() }, $set: { status: 'active' } },
    { upsert: true }
  );
}

// Foydalanuvchi botni bloklasa / blokdan chiqarsa statusni yangilash
bot.on('my_chat_member', async (ctx) => {
  const upd = ctx.myChatMember;
  if (!upd || upd.chat.type !== 'private') return;
  const status = upd.new_chat_member.status === 'kicked' ? 'blocked' : 'active';
  await User.updateOne({ telegramId: upd.from.id }, { $set: { status } });
});

// ---------------------------------------------------------------------------
// Majburiy obuna xabarini chiqarish
// ---------------------------------------------------------------------------
function buildSubscriptionMessage(notJoined) {
  const lines = notJoined.map((ch) => `🔹 ${ch.title}`).join('\n');
  const text =
    `⚠️ Botdan foydalanish uchun quyidagi kanal/guruhlarga a'zo bo'ling:\n\n${lines}\n\n` +
    `A'zo bo'lgach, "✅ Tekshirish" tugmasini bosing.`;

  const buttons = notJoined.map((ch) => [Markup.button.url(`📢 ${ch.title}`, ch.link)]);
  buttons.push([Markup.button.callback('✅ Tekshirish', 'check_subscription')]);

  return { text, keyboard: Markup.inlineKeyboard(buttons) };
}

// ---------------------------------------------------------------------------
// /start
// ---------------------------------------------------------------------------
bot.start(async (ctx) => {
  await upsertUser(ctx.from.id);

  const { subscribed, notJoined } = await checkSubscription(bot, ctx.from.id);
  if (!subscribed) {
    const { text, keyboard } = buildSubscriptionMessage(notJoined);
    return ctx.reply(text, keyboard);
  }

  return ctx.reply(
    '🎬 Xush kelibsiz!\n\nKino kodini yuboring, men sizga kerakli videoni topib beraman.'
  );
});

// "✅ Tekshirish" tugmasi
bot.action('check_subscription', async (ctx) => {
  const { subscribed, notJoined } = await checkSubscription(bot, ctx.from.id);

  if (!subscribed) {
    await answerCb(ctx, "❌ Hali barcha kanallarga a'zo bo'lmadingiz");
    const { text, keyboard } = buildSubscriptionMessage(notJoined);
    return editOrReply(ctx, text, keyboard);
  }

  await answerCb(ctx);
  return editOrReply(ctx, '✅ Rahmat! Endi kino kodini yuborishingiz mumkin.');
});

// ---------------------------------------------------------------------------
// /admin - Admin panel bosh menyusi
// ---------------------------------------------------------------------------
function adminMainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📊 Statistika', 'admin_stats')],
    [Markup.button.callback('📢 Majburiy Obuna', 'admin_subs_menu')],
    [Markup.button.callback('🎬 Kino qo\'shish', 'admin_add_movie')],
    [Markup.button.callback('🗂 Kinolar ro\'yxati', 'admin_movies_list_0')],
    [Markup.button.callback('✉️ Reklama yuborish', 'admin_broadcast')],
  ]);
}

bot.command('admin', async (ctx) => {
  if (!isAdmin(ctx)) return;
  resetAdminState(ctx);
  await ctx.reply('🛠 Admin Panel', adminMainMenu());
});

bot.action('admin_back', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  resetAdminState(ctx);
  await answerCb(ctx);
  await editOrReply(ctx, '🛠 Admin Panel', adminMainMenu());
});

// ---------------------------------------------------------------------------
// 📊 Statistika
// ---------------------------------------------------------------------------
bot.action('admin_stats', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const [total, active, blocked, moviesCount, viewsAgg, topMovie] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ status: 'active' }),
    User.countDocuments({ status: 'blocked' }),
    Movie.countDocuments({}),
    Movie.aggregate([{ $group: { _id: null, total: { $sum: '$views' } } }]),
    Movie.findOne().sort({ views: -1 }),
  ]);

  const totalViews = viewsAgg[0]?.total || 0;

  const text =
    `📊 <b>Statistika</b>\n\n` +
    `👥 Jami foydalanuvchilar: ${total}\n` +
    `✅ Faol: ${active}\n` +
    `🚫 Bloklagan: ${blocked}\n` +
    `🎬 Jami kinolar: ${moviesCount}\n` +
    `👁 Jami ko'rishlar: ${totalViews}` +
    (topMovie ? `\n🏆 Eng ko'p ko'rilgan: ${esc(topMovie.code)} (${topMovie.views} marta)` : '');

  await editOrReply(ctx, text, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Orqaga', 'admin_back')]]),
  });
});

// ---------------------------------------------------------------------------
// 📢 Majburiy Obuna Boshqaruvi
// ---------------------------------------------------------------------------
bot.action('admin_subs_menu', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  resetAdminState(ctx);

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback("➕ Kanal/Guruh qo'shish", 'admin_add_channel')],
    [Markup.button.callback("❌ Kanal/Guruh o'chirish", 'admin_remove_channel_list')],
    [Markup.button.callback('📋 Kanallar ro\'yxati', 'admin_list_channels')],
    [Markup.button.callback('⬅️ Orqaga', 'admin_back')],
  ]);

  await editOrReply(ctx, '📢 Majburiy Obuna Boshqaruvi', keyboard);
});

// 📋 Kanallar ro'yxati
bot.action('admin_list_channels', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const settings = await getSettings();
  const channels = settings.channels || [];

  if (channels.length === 0) {
    return ctx.reply("📋 Hozircha majburiy kanal/guruh qo'shilmagan.");
  }

  const text = channels
    .map(
      (ch, i) =>
        `${i + 1}. ${ch.title} (${ch.type === 'channel' ? 'Kanal' : 'Guruh'})\nID: ${ch.id}\nLink: ${ch.link}`
    )
    .join('\n\n');

  await ctx.reply(`📋 Majburiy Kanal/Guruhlar:\n\n${text}`, { disable_web_page_preview: true });
});

// ➕ Kanal qo'shish - boshlash
bot.action('admin_add_channel', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  resetAdminState(ctx);
  ctx.adminState.mode = 'ADD_CHANNEL_WAIT_FORWARD';

  await ctx.reply(
    "➕ Kanal/Guruh qo'shish:\n\n" +
      "1) Botni shu kanal/guruhga ADMIN qilib qo'shing.\n" +
      "2) Keyin shu yerga kanaldan istalgan xabarni FORWARD qiling.\n" +
      "   Yoki kanal/guruh ID sini (masalan: -1001234567890) yoki @username ni yuboring " +
      "(guruhlar uchun shu usul qulayroq).\n\n" +
      "Bekor qilish uchun /admin yuboring."
  );
});

// ❌ Kanal o'chirish - ro'yxatni chiqarish
bot.action('admin_remove_channel_list', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const settings = await getSettings();
  const channels = settings.channels || [];

  if (channels.length === 0) {
    return ctx.reply("📋 O'chirish uchun kanal/guruh mavjud emas.");
  }

  const buttons = channels.map((ch) => [
    Markup.button.callback(`❌ ${ch.title}`, `remove_channel_${ch.id}`),
  ]);
  buttons.push([Markup.button.callback('⬅️ Orqaga', 'admin_subs_menu')]);

  await ctx.reply("❌ O'chirish uchun kanal/guruhni tanlang:", Markup.inlineKeyboard(buttons));
});

// ❌ Kanalni o'chirish - amalga oshirish
bot.action(/^remove_channel_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  const channelId = ctx.match[1];
  await answerCb(ctx);

  const settings = await getSettings();
  settings.channels = settings.channels.filter((ch) => ch.id !== channelId);
  await settings.save();

  await ctx.reply("✅ Kanal/Guruh ro'yxatdan o'chirildi.");
});

// ---------------------------------------------------------------------------
// 🎬 Kino qo'shish
// ---------------------------------------------------------------------------
bot.action('admin_add_movie', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  resetAdminState(ctx);
  ctx.adminState.mode = 'ADD_MOVIE_WAIT_VIDEO';

  await ctx.reply(
    "🎬 Kino qo'shish:\n\nVideoni (yoki video faylni dokument sifatida) caption (izoh) bilan birga shu yerga yuboring.\n\nBekor qilish uchun /admin yuboring."
  );
});

// ---------------------------------------------------------------------------
// 🗂 Kinolar ro'yxati (sahifalangan, ko'rilgan soni bilan)
// Callback data'da kino KODI emas, uning _id si ishlatiladi:
// Telegram callback_data 64 baytdan oshmasligi kerak, uzun kodlarda tugma xato berardi.
// ---------------------------------------------------------------------------
const MOVIES_PER_PAGE = 8;

async function renderMoviesListPage(page) {
  const totalCount = await Movie.countDocuments({});
  const totalPages = Math.max(1, Math.ceil(totalCount / MOVIES_PER_PAGE));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);

  const movies = await Movie.find({})
    .sort({ createdAt: -1 })
    .skip(safePage * MOVIES_PER_PAGE)
    .limit(MOVIES_PER_PAGE)
    .lean();

  if (movies.length === 0) {
    return {
      text: "🗂 Hozircha bazada kino yo'q.",
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('⬅️ Orqaga', 'admin_back')]]),
    };
  }

  const text =
    `🗂 <b>Kinolar ro'yxati</b> (${totalCount} ta, sahifa ${safePage + 1}/${totalPages})\n\n` +
    'Tafsilot va o\'chirish uchun kodni bosing:';

  const movieButtons = movies.map((m) => [
    Markup.button.callback(`🎬 ${m.code} — 👁 ${m.views || 0}`, `movie_detail_${m._id}`),
  ]);

  const navRow = [];
  if (safePage > 0) navRow.push(Markup.button.callback('⬅️', `admin_movies_list_${safePage - 1}`));
  if (safePage < totalPages - 1) navRow.push(Markup.button.callback('➡️', `admin_movies_list_${safePage + 1}`));
  if (navRow.length) movieButtons.push(navRow);

  movieButtons.push([Markup.button.callback('⬅️ Orqaga', 'admin_back')]);

  return { text, keyboard: Markup.inlineKeyboard(movieButtons) };
}

bot.action(/^admin_movies_list_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  const page = Number(ctx.match[1]) || 0;
  const { text, keyboard } = await renderMoviesListPage(page);
  await editOrReply(ctx, text, { parse_mode: 'HTML', ...keyboard });
});

// 🎬 Bitta kino tafsiloti
bot.action(/^movie_detail_([a-f0-9]{24})$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const movie = await Movie.findById(ctx.match[1]);

  if (!movie) {
    return ctx.reply("⚠️ Bu kino topilmadi (o'chirilgan bo'lishi mumkin).");
  }

  const text =
    `🎬 <b>Kino tafsiloti</b>\n\n` +
    `🔢 Kod: ${esc(movie.code)}\n` +
    `👁 Ko'rilgan: ${movie.views || 0} marta\n` +
    `📝 Izoh: ${movie.caption ? esc(movie.caption) : '—'}\n` +
    `🗓 Qo'shilgan: ${movie.createdAt.toLocaleDateString('uz-UZ')}`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('✏️ Izohni o\'zgartirish', `movie_edit_caption_${movie._id}`)],
    [Markup.button.callback("🗑 O'chirish", `movie_delete_${movie._id}`)],
    [Markup.button.callback('⬅️ Ro\'yxatga qaytish', 'admin_movies_list_0')],
  ]);

  await editOrReply(ctx, text, { parse_mode: 'HTML', ...keyboard });
});

// 🗑 Kinoni o'chirish — avval tasdiqlash so'raladi (tasodifiy bosishdan himoya)
bot.action(/^movie_delete_([a-f0-9]{24})$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const movie = await Movie.findById(ctx.match[1]).lean();
  if (!movie) return ctx.reply('⚠️ Kino topilmadi yoki allaqachon o\'chirilgan.');

  await editOrReply(ctx, `🗑 "${esc(movie.code)}" kinosini rostdan o'chirasizmi?`, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [Markup.button.callback("✅ Ha, o'chirish", `movie_delconfirm_${movie._id}`)],
      [Markup.button.callback('⬅️ Yo\'q, orqaga', `movie_detail_${movie._id}`)],
    ]),
  });
});

bot.action(/^movie_delconfirm_([a-f0-9]{24})$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const movie = await Movie.findByIdAndDelete(ctx.match[1]).lean();

  if (!movie) {
    await ctx.reply('⚠️ Kino topilmadi yoki allaqachon o\'chirilgan.');
  } else {
    await ctx.reply(`✅ Kino ("${movie.code}") bazadan o'chirildi.`);
  }

  const { text, keyboard } = await renderMoviesListPage(0);
  await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
});

// ✏️ Kino izohini o'zgartirish - boshlash
bot.action(/^movie_edit_caption_([a-f0-9]{24})$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const movie = await Movie.findById(ctx.match[1]);
  if (!movie) return ctx.reply('⚠️ Kino topilmadi.');

  resetAdminState(ctx);
  ctx.adminState.mode = 'EDIT_CAPTION_WAIT_TEXT';
  ctx.adminState.temp.movieId = String(movie._id);

  const currentCaption = movie.caption ? movie.caption : '—';
  await ctx.reply(
    `✏️ "${movie.code}" kinosi uchun yangi izoh yuboring.\n\n` +
    `Hozirgi izoh: ${currentCaption}\n\n` +
    `Izohni o'chirish uchun - (tire) yuboring.\n` +
    `Bekor qilish uchun /admin yuboring.`
  );
});

// ---------------------------------------------------------------------------
// ✉️ Reklama (Broadcast)
// ---------------------------------------------------------------------------
bot.action('admin_broadcast', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  if (broadcastRunning) {
    return ctx.reply('⏳ Oldingi reklama hali yuborilmoqda. Tugashini kuting.');
  }

  resetAdminState(ctx);
  ctx.adminState.mode = 'BROADCAST_WAIT_MESSAGE';

  await ctx.reply(
    "✉️ Reklama xabarini yuboring (matn, rasm, video — istalgan turdagi xabar).\n" +
      "Xabar barcha foydalanuvchilarga nusxa (copy) qilib yuboriladi.\n\n" +
      "Bekor qilish uchun /admin yuboring."
  );
});

async function runBroadcast(adminChatId, fromChatId, messageId) {
  broadcastRunning = true;
  let success = 0;
  let blockedCount = 0;
  let failed = 0;

  try {
    const users = await User.find({ status: 'active' }).select('telegramId').lean();
    await bot.telegram.sendMessage(adminChatId, `⏳ Yuborish boshlandi... Jami: ${users.length} foydalanuvchi.`);

    for (const u of users) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await bot.telegram.copyMessage(u.telegramId, fromChatId, messageId);
          success += 1;
          break;
        } catch (err) {
          const code = err.response && err.response.error_code;
          if (code === 429) {
            // Flood limit: Telegram aytgan vaqtcha kutib, qayta urinamiz
            const wait = (err.response.parameters?.retry_after || 5) * 1000;
            await sleep(wait);
            continue;
          }
          if (code === 403) {
            // Faqat haqiqatan bloklagan / o'chirilgan akkauntlarni "blocked" deb belgilaymiz
            blockedCount += 1;
            await User.updateOne({ telegramId: u.telegramId }, { $set: { status: 'blocked' } });
          } else {
            failed += 1;
            console.error(`Broadcast xatosi (${u.telegramId}):`, err.message);
          }
          break;
        }
      }
      // Telegram limiti: ~30 xabar/soniya
      await sleep(40);
    }

    await bot.telegram.sendMessage(
      adminChatId,
      `✅ Xabar yuborish yakunlandi!\n\n` +
        `📨 ${success} ta odamga yetib bordi.\n` +
        `🚫 ${blockedCount} ta odam botni bloklagan.` +
        (failed ? `\n⚠️ ${failed} ta boshqa xato.` : '')
    );
  } catch (err) {
    console.error('❌ Broadcast to\'xtadi:', err);
    await bot.telegram
      .sendMessage(adminChatId, `❌ Reklama yuborish to'xtadi: ${err.message}\n📨 Yuborilgan: ${success}`)
      .catch(() => {});
  } finally {
    broadcastRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Kanal/guruhni forward yoki ID/@username orqali aniqlash
// ---------------------------------------------------------------------------
async function resolveChannelFromMessage(msg) {
  // Yangi Bot API: forward_origin; eski: forward_from_chat; anonim guruh admini: sender_chat
  const origin = msg.forward_origin;
  if (origin && origin.type === 'channel' && origin.chat) return origin.chat;
  if (origin && origin.type === 'chat' && origin.sender_chat) return origin.sender_chat;
  if (msg.forward_from_chat) return msg.forward_from_chat;

  const text = msg.text && msg.text.trim();
  if (text && (/^-?\d+$/.test(text) || /^@[A-Za-z0-9_]{4,}$/.test(text))) {
    try {
      return await bot.telegram.getChat(text);
    } catch (e) {
      return { error: e.description || e.message };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Admindan keladigan xabarlarni holatga (state) qarab qayta ishlash
// (Bu handler oddiy foydalanuvchi xabarlaridan OLDIN ishlashi kerak)
// ---------------------------------------------------------------------------
bot.on('message', async (ctx, next) => {
  if (!isAdmin(ctx) || !isPrivate(ctx) || !ctx.adminState.mode) {
    return next();
  }

  const msg = ctx.message;

  // ---- 1) Kanal qo'shish: forward yoki ID kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_CHANNEL_WAIT_FORWARD') {
    const chat = await resolveChannelFromMessage(msg);
    if (!chat) {
      return ctx.reply(
        "⚠️ Iltimos, kanaldan xabarni FORWARD qiling yoki kanal/guruh ID sini (-100...) yoki @username ni yuboring."
      );
    }
    if (chat.error) {
      return ctx.reply(
        `⚠️ Kanal/guruh topilmadi: ${chat.error}\nBot u yerda admin ekanini tekshirib, qayta yuboring.`
      );
    }

    // Bot shu chatda admin ekanini tekshirish — aks holda obunani tekshira olmaydi
    try {
      const me = await bot.telegram.getChatMember(chat.id, ctx.botInfo.id);
      if (!['administrator', 'creator'].includes(me.status)) {
        return ctx.reply("⚠️ Bot bu kanal/guruhda ADMIN emas. Avval botni admin qiling, so'ng qayta yuboring.");
      }
    } catch (e) {
      return ctx.reply("⚠️ Bot bu kanal/guruhga kira olmadi. Avval botni admin qiling, so'ng qayta yuboring.");
    }

    const settings = await getSettings();
    if (settings.channels.some((ch) => ch.id === String(chat.id))) {
      resetAdminState(ctx);
      return ctx.reply("ℹ️ Bu kanal/guruh allaqachon ro'yxatda bor.");
    }

    ctx.adminState.temp.channelId = String(chat.id);
    ctx.adminState.temp.channelTitle = chat.title || chat.username || 'Nomsiz';
    ctx.adminState.temp.channelType = chat.type === 'channel' ? 'channel' : 'group';
    ctx.adminState.mode = 'ADD_CHANNEL_WAIT_LINK';

    const hint = chat.username ? `\n\nOchiq kanal uchun: https://t.me/${chat.username}` : '';
    await ctx.reply(
      "🔗 Endi shu kanal/guruhning ODDIY foydalanuvchi bosishi mumkin bo'lgan havolasini (link) yuboring.\n" +
        "Masalan: https://t.me/kanalim yoki https://t.me/+xxxxxxx (maxfiy kanal uchun invite link)." +
        hint
    );
    return;
  }

  // ---- 2) Kanal qo'shish: link kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_CHANNEL_WAIT_LINK') {
    const link = msg.text && msg.text.trim();
    if (!link || !/^https?:\/\/\S+$/.test(link)) {
      return ctx.reply('⚠️ Iltimos, to\'g\'ri havola (link) yuboring (http... bilan boshlanishi kerak).');
    }

    const settings = await getSettings();
    settings.channels.push({
      id: ctx.adminState.temp.channelId,
      title: ctx.adminState.temp.channelTitle,
      link,
      type: ctx.adminState.temp.channelType,
    });
    await settings.save();

    await ctx.reply(`✅ "${ctx.adminState.temp.channelTitle}" majburiy obuna ro'yxatiga qo'shildi.`);
    resetAdminState(ctx);
    return;
  }

  // ---- 3) Kino qo'shish: video kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_MOVIE_WAIT_VIDEO') {
    let fileId = null;
    let fileType = 'video';
    if (msg.video) {
      fileId = msg.video.file_id;
    } else if (msg.document && (msg.document.mime_type || '').startsWith('video/')) {
      fileId = msg.document.file_id;
      fileType = 'document';
    }

    if (!fileId) {
      return ctx.reply('⚠️ Iltimos, video fayl yuboring (caption bilan birga bo\'lishi mumkin).');
    }

    ctx.adminState.temp.file_id = fileId;
    ctx.adminState.temp.file_type = fileType;
    ctx.adminState.temp.caption = msg.caption || '';
    ctx.adminState.mode = 'ADD_MOVIE_WAIT_CODE';

    await ctx.reply("🔢 Endi shu kino uchun KOD kiriting (masalan: 1001):");
    return;
  }

  // ---- 4) Kino qo'shish: kod kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_MOVIE_WAIT_CODE') {
    const code = msg.text && msg.text.trim();
    if (!code || code.startsWith('/')) {
      return ctx.reply('⚠️ Iltimos, faqat matn (kod) yuboring.');
    }

    const exists = await Movie.findOne({ code });
    if (exists) {
      return ctx.reply('⚠️ Bu kod allaqachon mavjud. Boshqa kod kiriting:');
    }

    const movie = await Movie.create({
      code,
      file_id: ctx.adminState.temp.file_id,
      file_type: ctx.adminState.temp.file_type,
      caption: ctx.adminState.temp.caption,
    });

    await ctx.reply(
      `✅ Kino bazaga saqlandi!\n\n` +
        `🔢 Kod: ${movie.code}\n` +
        `📝 Izoh: ${movie.caption ? movie.caption : '—'}\n` +
        `👁 Ko'rilgan: 0 marta`
    );

    resetAdminState(ctx);
    return;
  }

  // ---- 5) Reklama: xabar kutilmoqda ----
  if (ctx.adminState.mode === 'BROADCAST_WAIT_MESSAGE') {
    resetAdminState(ctx);
    if (broadcastRunning) {
      return ctx.reply('⏳ Oldingi reklama hali yuborilmoqda.');
    }
    // MUHIM: await qilinmaydi. Aks holda webhook so'rovi uzoq vaqt ochiq qoladi,
    // Telegram javob kelmadi deb update'ni qayta yuboradi va reklama
    // foydalanuvchilarga bir necha marta boradi.
    runBroadcast(msg.chat.id, msg.chat.id, msg.message_id);
    return;
  }

  // ---- 6) Kino izohini o'zgartirish: yangi izoh kutilmoqda ----
  if (ctx.adminState.mode === 'EDIT_CAPTION_WAIT_TEXT') {
    const newCaption = msg.text && msg.text.trim();
    if (!newCaption) {
      return ctx.reply('⚠️ Iltimos, matn yuboring.');
    }

    const movie = await Movie.findById(ctx.adminState.temp.movieId);
    if (!movie) {
      resetAdminState(ctx);
      return ctx.reply('⚠️ Kino topilmadi (o\'chirilgan bo\'lishi mumkin).');
    }

    // Tireni izohni tozalash uchun ishlatish
    movie.caption = newCaption === '-' ? '' : newCaption;
    await movie.save();

    resetAdminState(ctx);
    await ctx.reply(
      `✅ Kino izoh muvaffaqiyatli yangilandi!\n\n` +
        `🔢 Kod: ${movie.code}\n` +
        `📝 Yangi izoh: ${movie.caption ? movie.caption : '—'}`
    );
    return;
  }

  return next();
});

// ---------------------------------------------------------------------------
// Kino kodini qidirish (oddiy foydalanuvchi ham, admin ham)
// ---------------------------------------------------------------------------
const CAPTION_LIMIT = 1024; // Telegram media caption limiti

bot.on('text', async (ctx) => {
  const code = ctx.message.text.trim();
  if (code.startsWith('/')) return; // noma'lum buyruqlarni kod deb qidirmaymiz

  const admin = isAdmin(ctx);

  if (!admin) {
    await upsertUser(ctx.from.id);

    const { subscribed, notJoined } = await checkSubscription(bot, ctx.from.id);
    if (!subscribed) {
      const { text, keyboard } = buildSubscriptionMessage(notJoined);
      return ctx.reply(text, keyboard);
    }
  }

  // $inc — bir vaqtda ko'p so'rov kelganda ko'rishlar soni yo'qolmasligi uchun
  // Admin tekshirib ko'rganda statistika buzilmasin
  const movie = admin
    ? await Movie.findOne({ code })
    : await Movie.findOneAndUpdate({ code }, { $inc: { views: 1 } }, { new: true });

  if (!movie) {
    return ctx.reply("❌ Bunday kodga ega kino topilmadi. Kodni tekshirib qaytadan urinib ko'ring.");
  }

  const suffix = `\n\n👁 Ko'rilgan: ${movie.views} marta`;
  let baseCaption = movie.caption || `Kodi: ${movie.code}`;
  if (baseCaption.length + suffix.length > CAPTION_LIMIT) {
    baseCaption = baseCaption.slice(0, CAPTION_LIMIT - suffix.length - 1) + '…';
  }
  const caption = baseCaption + suffix;

  if (movie.file_type === 'document') {
    await ctx.replyWithDocument(movie.file_id, { caption });
  } else {
    await ctx.replyWithVideo(movie.file_id, { caption, supports_streaming: true });
  }
});

module.exports = bot;
