const { Telegraf, Markup } = require('telegraf');

const Movie = require('./Movie');
const User = require('./User');
const Admin = require('./Admin');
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

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Kinoning ko'rinadigan nomi: title -> izohning birinchi qatori -> "Kino <kod>"
function movieName(m) {
  if (m.title) return m.title;
  const firstLine = String(m.caption || '').split('\n').find((l) => l.trim());
  return firstLine ? firstLine.trim() : `Kino ${m.code}`;
}

const shortLabel = (s, n = 32) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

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

// Panel orqali qo'shilgan adminlar xotirada (cache) turadi, o'zgarganda yangilanadi
const dbAdminIds = new Set();
let dbAdminsLoaded = false;

async function loadDbAdmins() {
  try {
    const list = await Admin.find({}).select('telegramId').lean();
    dbAdminIds.clear();
    list.forEach((a) => dbAdminIds.add(a.telegramId));
    dbAdminsLoaded = true;
  } catch (err) {
    console.error('⚠️ Adminlarni yuklashda xato:', err.message);
  }
}

bot.use(async (ctx, next) => {
  if (!dbAdminsLoaded) await loadDbAdmins();
  return next();
});

// .env dagi (asosiy) yoki panel orqali qo'shilgan admin
function isAdmin(ctx) {
  return Boolean(ctx.from && (ADMIN_IDS.has(ctx.from.id) || dbAdminIds.has(ctx.from.id)));
}

// Faqat .env dagi adminlar boshqa adminlarni qo'sha/o'chira oladi
function isMainAdmin(ctx) {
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
// Pastki doimiy menyu (reply keyboard)
// ---------------------------------------------------------------------------
const BTN = {
  search: '🔍 Qidirish',
  top: '🔥 Top kinolar',
  fresh: '🆕 Yangi kinolar',
  saved: '⭐ Saqlanganlar',
};

const mainMenu = Markup.keyboard([
  [BTN.search, BTN.top],
  [BTN.fresh, BTN.saved],
]).resize();

const WELCOME_TEXT =
  '🎬 Xush kelibsiz!\n\nKino <b>kodini</b> yoki <b>nomini</b> yuboring — men topib beraman.\n' +
  'Pastdagi menyudan ham foydalanishingiz mumkin 👇';

// Obuna tekshiruvi. Obuna bo'lmasa xabar chiqaradi va false qaytaradi.
// `pending` — foydalanuvchi yozgan kod/nom: obuna bo'lgach "Tekshirish" bosilsa avtomatik yuboriladi.
async function requireSubscription(ctx, pending = '') {
  if (isAdmin(ctx)) return true;
  await upsertUser(ctx.from.id);

  const { subscribed, notJoined } = await checkSubscription(bot, ctx.from.id);
  if (subscribed) return true;

  await User.updateOne({ telegramId: ctx.from.id }, { $set: { pendingQuery: pending } });
  const { text, keyboard } = buildSubscriptionMessage(notJoined);
  await ctx.reply(text, keyboard);
  return false;
}

// ---------------------------------------------------------------------------
// /start
// ---------------------------------------------------------------------------
bot.start(async (ctx) => {
  await upsertUser(ctx.from.id);
  if (!(await requireSubscription(ctx))) return;
  return ctx.reply(WELCOME_TEXT, { parse_mode: 'HTML', ...mainMenu });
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

  // Obunadan oldin yozgan kodi/nomini olib, bazadan tozalaymiz (bir marta ishlashi uchun)
  const prev = await User.findOneAndUpdate(
    { telegramId: ctx.from.id },
    { $set: { pendingQuery: '', status: 'active' } },
    { new: false }
  ).lean();
  const pending = prev && prev.pendingQuery;

  await editOrReply(ctx, '✅ Rahmat! Obuna tasdiqlandi.');
  await ctx.reply(WELCOME_TEXT, { parse_mode: 'HTML', ...mainMenu });

  // Foydalanuvchi qaytadan kod yozmasligi uchun — avvalgi so'rovini shu yerning o'zida bajaramiz
  if (pending) await handleQuery(ctx, pending);
});

// ---------------------------------------------------------------------------
// /admin - Admin panel bosh menyusi
// ---------------------------------------------------------------------------
function adminMainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📊 Statistika', 'admin_stats')],
    [Markup.button.callback('📢 Majburiy Obuna', 'admin_subs_menu')],
    [Markup.button.callback('🎬 Kino qo\'shish', 'admin_add_movie')],
    [Markup.button.callback('📥 Ko\'p kino qo\'shish', 'admin_bulk_add')],
    [Markup.button.callback('🗂 Kinolar ro\'yxati', 'admin_movies_list_0')],
    [Markup.button.callback('✉️ Reklama yuborish', 'admin_broadcast')],
    [Markup.button.callback('👮 Adminlar', 'admin_admins')],
    [Markup.button.callback('💾 Zaxira nusxa', 'admin_backup')],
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

  const DAY = 24 * 60 * 60 * 1000;
  const [total, active, blocked, new24h, new7d, moviesCount, viewsAgg, topMovies, favAgg] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ status: 'active' }),
    User.countDocuments({ status: 'blocked' }),
    User.countDocuments({ joinedAt: { $gte: new Date(Date.now() - DAY) } }),
    User.countDocuments({ joinedAt: { $gte: new Date(Date.now() - 7 * DAY) } }),
    Movie.countDocuments({}),
    Movie.aggregate([{ $group: { _id: null, total: { $sum: '$views' } } }]),
    Movie.find().sort({ views: -1 }).limit(5).lean(),
    User.aggregate([{ $group: { _id: null, total: { $sum: { $size: { $ifNull: ['$favorites', []] } } } } }]),
  ]);

  const totalViews = viewsAgg[0]?.total || 0;
  const totalFavs = favAgg[0]?.total || 0;

  const top = topMovies.length
    ? '\n\n🏆 <b>Eng ko\'p ko\'rilgan 5 ta kino:</b>\n' +
      topMovies
        .map((m, i) => `${i + 1}. ${esc(shortLabel(movieName(m), 30))} (${esc(m.code)}) — 👁 ${m.views || 0}`)
        .join('\n')
    : '';

  const text =
    `📊 <b>Statistika</b>\n\n` +
    `👥 Jami foydalanuvchilar: ${total}\n` +
    `✅ Faol: ${active}\n` +
    `🚫 Bloklagan: ${blocked}\n` +
    `🆕 Oxirgi 24 soatda qo'shilgan: ${new24h}\n` +
    `📅 Oxirgi 7 kunda qo'shilgan: ${new7d}\n\n` +
    `🎬 Jami kinolar: ${moviesCount}\n` +
    `👁 Jami ko'rishlar: ${totalViews}\n` +
    `⭐ Saqlashlar: ${totalFavs}` +
    top;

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
    Markup.button.callback(`🎬 ${m.code} · ${shortLabel(movieName(m), 24)} · 👁 ${m.views || 0}`, `movie_detail_${m._id}`),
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
    `🏷 Nom: ${esc(movieName(movie))}\n` +
    `👁 Ko'rilgan: ${movie.views || 0} marta\n` +
    `📝 Izoh: ${movie.caption ? esc(movie.caption) : '—'}\n` +
    `🗓 Qo'shilgan: ${movie.createdAt.toLocaleDateString('uz-UZ')}`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🏷 Nomni o\'zgartirish', `movie_edit_title_${movie._id}`)],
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

// 🏷 Kino nomini o'zgartirish - boshlash
bot.action(/^movie_edit_title_([a-f0-9]{24})$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const movie = await Movie.findById(ctx.match[1]);
  if (!movie) return ctx.reply('⚠️ Kino topilmadi.');

  resetAdminState(ctx);
  ctx.adminState.mode = 'EDIT_TITLE_WAIT_TEXT';
  ctx.adminState.temp.movieId = String(movie._id);

  await ctx.reply(
    `🏷 "${movie.code}" kinosi uchun yangi NOM yuboring.\n\n` +
      `Hozirgi nom: ${movieName(movie)}\n\n` +
      `Nomni o'chirish uchun - (tire) yuboring.\n` +
      `Bekor qilish uchun /admin yuboring.`
  );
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
// 📥 Ko'p kino qo'shish: video yuborasiz — kod avtomatik beriladi
// ---------------------------------------------------------------------------
async function nextMovieCode() {
  const rows = await Movie.find({ code: /^\d{1,9}$/ }).select('code').lean();
  if (rows.length === 0) return '1001';
  return String(Math.max(...rows.map((r) => Number(r.code))) + 1);
}

// Ikki video bir vaqtda kelsa bir xil kod chiqib qolishi mumkin — unique xato bo'lsa qayta urinamiz
async function createMovieAutoCode(data) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = await nextMovieCode();
    try {
      return await Movie.create({ ...data, code });
    } catch (err) {
      if (err && err.code === 11000) continue;
      throw err;
    }
  }
  throw new Error('Bo\'sh kod topilmadi');
}

bot.action('admin_bulk_add', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  resetAdminState(ctx);
  ctx.adminState.mode = 'BULK_ADD_WAIT_VIDEO';
  ctx.adminState.temp = { count: 0 };

  await ctx.reply(
    "📥 Ko'p kino qo'shish\n\n" +
      "Videolarni (izoh bilan) ketma-ket yuboravering. Har biriga kod avtomatik beriladi, " +
      "nom esa izohning birinchi qatoridan olinadi.\n\n" +
      "Tugatgach «✅ Tugatish» tugmasini bosing yoki /admin yuboring.",
    Markup.inlineKeyboard([[Markup.button.callback('✅ Tugatish', 'admin_back')]])
  );
});

// ---------------------------------------------------------------------------
// 👮 Adminlarni boshqarish (faqat .env dagi asosiy adminlar uchun)
// ---------------------------------------------------------------------------
async function renderAdminsPage() {
  const dbAdmins = await Admin.find({}).sort({ addedAt: 1 }).lean();

  const mainLines = [...ADMIN_IDS].map((id) => `⭐ <code>${id}</code> (asosiy)`).join('\n');
  const dbLines = dbAdmins.length
    ? dbAdmins.map((a) => `👤 <code>${a.telegramId}</code>${a.name ? ' — ' + esc(a.name) : ''}`).join('\n')
    : '<i>Qo\'shilgan adminlar yo\'q</i>';

  const text =
    `👮 <b>Adminlar</b>\n\n${mainLines}\n\n${dbLines}\n\n` +
    `Asosiy adminlar .env faylidagi ADMIN_ID orqali beriladi va bu yerdan o'chirilmaydi.`;

  const buttons = dbAdmins.map((a) => [
    Markup.button.callback(`❌ ${shortLabel(a.name || String(a.telegramId), 24)} (${a.telegramId})`, `adm_del_${a.telegramId}`),
  ]);
  buttons.push([Markup.button.callback("➕ Admin qo'shish", 'adm_add')]);
  buttons.push([Markup.button.callback('⬅️ Orqaga', 'admin_back')]);

  return { text, keyboard: Markup.inlineKeyboard(buttons) };
}

bot.action('admin_admins', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  if (!isMainAdmin(ctx)) return answerCb(ctx, '⚠️ Adminlarni faqat asosiy adminlar boshqara oladi');
  await answerCb(ctx);
  resetAdminState(ctx);
  const { text, keyboard } = await renderAdminsPage();
  await editOrReply(ctx, text, { parse_mode: 'HTML', ...keyboard });
});

bot.action('adm_add', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  if (!isMainAdmin(ctx)) return answerCb(ctx, '⚠️ Faqat asosiy adminlar uchun');
  await answerCb(ctx);
  resetAdminState(ctx);
  ctx.adminState.mode = 'ADD_ADMIN_WAIT';

  await ctx.reply(
    "➕ Yangi admin qo'shish\n\n" +
      "Quyidagilardan birini yuboring:\n" +
      "• yangi adminning Telegram ID raqamini (ID ni @userinfobot orqali bilib olish mumkin)\n" +
      "• yoki uning biror xabarini shu yerga forward qiling\n\n" +
      "Bekor qilish uchun /admin yuboring."
  );
});

bot.action(/^adm_del_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  if (!isMainAdmin(ctx)) return answerCb(ctx, '⚠️ Faqat asosiy adminlar uchun');

  const id = Number(ctx.match[1]);
  const removed = await Admin.findOneAndDelete({ telegramId: id }).lean();
  dbAdminIds.delete(id);
  await answerCb(ctx, removed ? "✅ Admin o'chirildi" : '⚠️ Admin topilmadi');

  const { text, keyboard } = await renderAdminsPage();
  await editOrReply(ctx, text, { parse_mode: 'HTML', ...keyboard });
});

// ---------------------------------------------------------------------------
// 💾 Zaxira nusxa: kinolar va majburiy kanallar JSON fayl qilib yuboriladi
// ---------------------------------------------------------------------------
async function sendBackup(ctx) {
  const [movies, settings] = await Promise.all([
    Movie.find({}).sort({ createdAt: 1 }).lean(),
    getSettings(),
  ]);

  const data = {
    exportedAt: new Date().toISOString(),
    movies: movies.map((m) => ({
      code: m.code,
      title: m.title || '',
      caption: m.caption || '',
      file_id: m.file_id,
      file_type: m.file_type,
      views: m.views || 0,
      createdAt: m.createdAt,
    })),
    channels: (settings.channels || []).map((c) => ({ id: c.id, title: c.title, link: c.link, type: c.type })),
  };

  const stamp = new Date().toISOString().slice(0, 10);
  await ctx.replyWithDocument(
    { source: Buffer.from(JSON.stringify(data, null, 2), 'utf-8'), filename: `kino-bot-backup-${stamp}.json` },
    {
      caption:
        `💾 Zaxira nusxa: ${data.movies.length} ta kino, ${data.channels.length} ta kanal.\n` +
        `Eslatma: file_id lar faqat shu bot tokeni uchun ishlaydi.`,
    }
  );
}

bot.action('admin_backup', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  await sendBackup(ctx);
});

bot.command('backup', async (ctx) => {
  if (!isAdmin(ctx)) return;
  await sendBackup(ctx);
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

bot.action('broadcast_confirm', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);

  const st = ctx.adminState;
  if (st.mode !== 'BROADCAST_CONFIRM' || !st.temp.messageId) {
    return editOrReply(ctx, '⚠️ Bu so\'rov eskirgan. Qaytadan /admin orqali reklama yuboring.');
  }
  if (broadcastRunning) {
    resetAdminState(ctx);
    return editOrReply(ctx, '⏳ Oldingi reklama hali yuborilmoqda.');
  }

  const { chatId, messageId } = st.temp;
  resetAdminState(ctx);
  await editOrReply(ctx, '🚀 Reklama yuborish boshlandi.');

  // MUHIM: await qilinmaydi. Aks holda webhook so'rovi uzoq vaqt ochiq qoladi,
  // Telegram javob kelmadi deb update'ni qayta yuboradi va reklama
  // foydalanuvchilarga bir necha marta boradi.
  runBroadcast(chatId, chatId, messageId);
});

bot.action('broadcast_cancel', async (ctx) => {
  if (!isAdmin(ctx)) return answerCb(ctx);
  await answerCb(ctx);
  resetAdminState(ctx);
  await editOrReply(ctx, '❌ Reklama bekor qilindi.');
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

    ctx.adminState.temp.code = code;
    ctx.adminState.mode = 'ADD_MOVIE_WAIT_TITLE';
    await ctx.reply(
      "🏷 Endi kino NOMINI yuboring (foydalanuvchilar nom bo'yicha qidirishi uchun).\n\n" +
        "- (tire) yuborsangiz, izohning birinchi qatori nom bo'ladi."
    );
    return;
  }

  // ---- 4b) Kino qo'shish: nom kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_MOVIE_WAIT_TITLE') {
    const rawTitle = msg.text && msg.text.trim();
    if (!rawTitle || rawTitle.startsWith('/')) {
      return ctx.reply('⚠️ Iltimos, matn (nom) yuboring yoki - (tire) yuboring.');
    }

    // Kod shu orada band qilinib qolgan bo'lishi mumkin (ikki admin bir vaqtda ishlaganda)
    const code = ctx.adminState.temp.code;
    if (await Movie.findOne({ code })) {
      ctx.adminState.mode = 'ADD_MOVIE_WAIT_CODE';
      return ctx.reply('⚠️ Bu kod endi band bo\'lib qoldi. Boshqa kod kiriting:');
    }

    const movie = await Movie.create({
      code,
      title: rawTitle === '-' ? '' : rawTitle.slice(0, 100),
      file_id: ctx.adminState.temp.file_id,
      file_type: ctx.adminState.temp.file_type,
      caption: ctx.adminState.temp.caption,
    });

    await ctx.reply(
      `✅ Kino bazaga saqlandi!\n\n` +
        `🔢 Kod: ${movie.code}\n` +
        `🏷 Nom: ${movieName(movie)}\n` +
        `📝 Izoh: ${movie.caption ? movie.caption : '—'}\n` +
        `👁 Ko'rilgan: 0 marta`
    );

    resetAdminState(ctx);
    return;
  }

  // ---- 4c) Ko'p kino qo'shish: har bir video avtomatik kod bilan saqlanadi ----
  if (ctx.adminState.mode === 'BULK_ADD_WAIT_VIDEO') {
    let fileId = null;
    let fileType = 'video';
    if (msg.video) {
      fileId = msg.video.file_id;
    } else if (msg.document && (msg.document.mime_type || '').startsWith('video/')) {
      fileId = msg.document.file_id;
      fileType = 'document';
    }

    if (!fileId) {
      return ctx.reply('⚠️ Video yuboring. Tugatish uchun /admin yuboring.');
    }

    const caption = msg.caption || '';
    const firstLine = caption.split('\n').find((l) => l.trim()) || '';
    const movie = await createMovieAutoCode({
      file_id: fileId,
      file_type: fileType,
      caption,
      title: firstLine.trim().slice(0, 100),
    });

    ctx.adminState.temp.count = (ctx.adminState.temp.count || 0) + 1;
    await ctx.reply(
      `✅ Saqlandi — kod: ${movie.code}${movie.title ? '\n🏷 ' + movie.title : ''}\n` +
        `Shu sessiyada jami: ${ctx.adminState.temp.count} ta. Yana video yuboring.`,
      Markup.inlineKeyboard([[Markup.button.callback('✅ Tugatish', 'admin_back')]])
    );
    return;
  }

  // ---- 4d) Admin qo'shish: ID yoki forward kutilmoqda ----
  if (ctx.adminState.mode === 'ADD_ADMIN_WAIT') {
    if (!isMainAdmin(ctx)) {
      resetAdminState(ctx);
      return ctx.reply('⚠️ Adminlarni faqat asosiy adminlar boshqara oladi.');
    }

    let newId = null;
    let newName = '';

    const origin = msg.forward_origin;
    const fwdUser = (origin && origin.type === 'user' && origin.sender_user) || msg.forward_from;
    if (fwdUser) {
      newId = fwdUser.id;
      newName = [fwdUser.first_name, fwdUser.last_name].filter(Boolean).join(' ');
    } else if (origin && origin.type === 'hidden_user') {
      return ctx.reply("⚠️ Bu foydalanuvchi akkauntini yashirgan. Uning ID raqamini yuboring.");
    } else if (msg.text && /^\d{5,15}$/.test(msg.text.trim())) {
      newId = Number(msg.text.trim());
      try {
        const chat = await bot.telegram.getChat(newId); // faqat botni ishga tushirgan foydalanuvchi uchun ishlaydi
        newName = [chat.first_name, chat.last_name].filter(Boolean).join(' ');
      } catch (e) {
        /* ism topilmasa ham ID bilan qo'shamiz */
      }
    }

    if (!newId) {
      return ctx.reply('⚠️ ID raqam yuboring yoki foydalanuvchining xabarini forward qiling.');
    }
    if (ADMIN_IDS.has(newId) || dbAdminIds.has(newId)) {
      return ctx.reply('⚠️ Bu foydalanuvchi allaqachon admin.');
    }

    await Admin.create({ telegramId: newId, name: newName, addedBy: ctx.from.id });
    dbAdminIds.add(newId);
    resetAdminState(ctx);

    await ctx.reply(`✅ Yangi admin qo'shildi: ${newName ? newName + ' — ' : ''}${newId}`);
    // Yangi adminga xabar (agar u botni hali ishga tushirmagan bo'lsa, yuborilmaydi — muammo emas)
    bot.telegram
      .sendMessage(newId, "🛠 Siz botga admin qilib qo'shildingiz. Admin panel uchun /admin yuboring.")
      .catch(() => {});
    return;
  }

  // ---- 5) Reklama: xabar kutilmoqda ----
  if (ctx.adminState.mode === 'BROADCAST_WAIT_MESSAGE') {
    if (broadcastRunning) {
      resetAdminState(ctx);
      return ctx.reply('⏳ Oldingi reklama hali yuborilmoqda.');
    }

    // Darhol yubormaymiz: avval admin ko'rib chiqib, tasdiqlaydi
    const activeCount = await User.countDocuments({ status: 'active' });
    ctx.adminState.temp = { chatId: msg.chat.id, messageId: msg.message_id };
    ctx.adminState.mode = 'BROADCAST_CONFIRM';

    await ctx.reply(
      `📋 Yuqoridagi xabar ${activeCount} ta faol foydalanuvchiga yuboriladi.\n\nTasdiqlaysizmi?`,
      {
        reply_parameters: { message_id: msg.message_id },
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Ha, yuborish', 'broadcast_confirm')],
          [Markup.button.callback('❌ Bekor qilish', 'broadcast_cancel')],
        ]),
      }
    );
    return;
  }

  // ---- 6) Kino izohini o'zgartirish: yangi izoh kutilmoqda ----
  if (ctx.adminState.mode === 'EDIT_TITLE_WAIT_TEXT') {
    const newTitle = msg.text && msg.text.trim();
    if (!newTitle || newTitle.startsWith('/')) {
      return ctx.reply('⚠️ Iltimos, matn yuboring.');
    }

    const movie = await Movie.findById(ctx.adminState.temp.movieId);
    if (!movie) {
      resetAdminState(ctx);
      return ctx.reply('⚠️ Kino topilmadi (o\'chirilgan bo\'lishi mumkin).');
    }

    movie.title = newTitle === '-' ? '' : newTitle.slice(0, 100);
    await movie.save();

    resetAdminState(ctx);
    return ctx.reply(`✅ Kino nomi yangilandi!\n\n🔢 Kod: ${movie.code}\n🏷 Nom: ${movieName(movie)}`);
  }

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
// Kinoni yuborish (kod, nom qidiruvi, ro'yxatdagi tugmalar uchun umumiy)
// ---------------------------------------------------------------------------
const CAPTION_LIMIT = 1024; // Telegram media caption limiti
const MAX_FAVORITES = 100;
const SEARCH_LIMIT = 10;
const LIST_PER_PAGE = 8;

const NOT_FOUND_TEXT =
  "❌ Bunday kino topilmadi.\n\nKino kodini yoki nomini tekshirib, qaytadan urinib ko'ring. " +
  "Yoki pastdagi menyudan 🔥 Top / 🆕 Yangi kinolarni ko'ring.";

function favKeyboard(movieId, isFav) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(
        isFav ? '❌ Saqlanganlardan olib tashlash' : '⭐ Saqlash',
        `fav_${movieId}`
      ),
    ],
  ]);
}

// Kinoni topib, (admin bo'lmasa) ko'rishlar sonini oshiradi.
// $inc — bir vaqtda ko'p so'rov kelganda ko'rishlar soni yo'qolmasligi uchun.
// Admin tekshirib ko'rganda statistika buzilmasin.
async function findMovieForView(ctx, filter) {
  return isAdmin(ctx)
    ? Movie.findOne(filter).lean()
    : Movie.findOneAndUpdate(filter, { $inc: { views: 1 } }, { new: true }).lean();
}

async function sendMovie(ctx, movie) {
  const suffix = `\n\n👁 Ko'rilgan: ${movie.views} marta`;
  let baseCaption =
    movie.caption || (movie.title ? `${movie.title}\nKodi: ${movie.code}` : `Kodi: ${movie.code}`);
  if (baseCaption.length + suffix.length > CAPTION_LIMIT) {
    baseCaption = baseCaption.slice(0, CAPTION_LIMIT - suffix.length - 1) + '…';
  }
  const caption = baseCaption + suffix;

  const user = await User.findOne({ telegramId: ctx.from.id }).select('favorites').lean();
  const isFav = Boolean(user && (user.favorites || []).some((f) => String(f) === String(movie._id)));
  const keyboard = favKeyboard(movie._id, isFav);

  if (movie.file_type === 'document') {
    await ctx.replyWithDocument(movie.file_id, { caption, ...keyboard });
  } else {
    await ctx.replyWithVideo(movie.file_id, { caption, supports_streaming: true, ...keyboard });
  }
}

// Foydalanuvchi yozgan matnni qayta ishlash: avval aniq KOD, keyin NOM bo'yicha qidiruv
async function handleQuery(ctx, query) {
  const byCode = await findMovieForView(ctx, { code: query });
  if (byCode) return sendMovie(ctx, byCode);

  if (query.length < 2) return ctx.reply(NOT_FOUND_TEXT);

  // Nom (yoki eski kinolar uchun izoh) bo'yicha qidiruv
  const rx = new RegExp(escapeRegex(query), 'i');
  const found = await Movie.find({ $or: [{ title: rx }, { caption: rx }] })
    .sort({ views: -1, createdAt: -1 })
    .limit(SEARCH_LIMIT)
    .lean();

  if (found.length === 0) return ctx.reply(NOT_FOUND_TEXT);

  if (found.length === 1) {
    const one = await findMovieForView(ctx, { _id: found[0]._id });
    return one ? sendMovie(ctx, one) : ctx.reply(NOT_FOUND_TEXT);
  }

  const buttons = found.map((m) => [
    Markup.button.callback(`🎬 ${shortLabel(movieName(m), 32)} · ${m.code}`, `m_${m._id}`),
  ]);
  return ctx.reply(`🔎 "${query}" bo'yicha ${found.length} ta natija topildi.\nKerakli kinoni tanlang:`, {
    ...Markup.inlineKeyboard(buttons),
  });
}

// Ro'yxatdagi / qidiruv natijasidagi tugma bosilganda kinoni yuborish
bot.action(/^m_([a-f0-9]{24})$/, async (ctx) => {
  await answerCb(ctx);
  if (!(await requireSubscription(ctx))) return;

  const movie = await findMovieForView(ctx, { _id: ctx.match[1] });
  if (!movie) return ctx.reply("⚠️ Bu kino topilmadi (o'chirilgan bo'lishi mumkin).");
  return sendMovie(ctx, movie);
});

// ---------------------------------------------------------------------------
// ⭐ Saqlash / olib tashlash
// ---------------------------------------------------------------------------
bot.action(/^fav_([a-f0-9]{24})$/, async (ctx) => {
  const movieId = ctx.match[1];
  const telegramId = ctx.from.id;

  const exists = await Movie.exists({ _id: movieId });
  if (!exists) return answerCb(ctx, '⚠️ Bu kino topilmadi');

  const user = await User.findOne({ telegramId }).select('favorites').lean();
  const favs = (user && user.favorites) || [];
  const has = favs.some((f) => String(f) === movieId);

  if (has) {
    await User.updateOne({ telegramId }, { $pull: { favorites: movieId } });
  } else {
    if (favs.length >= MAX_FAVORITES) {
      return answerCb(ctx, `⚠️ Saqlanganlar ${MAX_FAVORITES} tadan oshmasligi kerak. Avval bittasini olib tashlang.`);
    }
    await User.updateOne({ telegramId }, { $addToSet: { favorites: movieId } }, { upsert: true });
  }

  await answerCb(ctx, has ? '❌ Saqlanganlardan olib tashlandi' : '⭐ Saqlandi');
  try {
    await ctx.editMessageReplyMarkup(favKeyboard(movieId, !has).reply_markup);
  } catch (e) {
    /* xabar o'zgarmagan yoki eskirgan — e'tiborsiz */
  }
});

// ---------------------------------------------------------------------------
// 🆕 Yangi / 🔥 Top / ⭐ Saqlanganlar ro'yxatlari (sahifalangan)
// ---------------------------------------------------------------------------
const LIST_TITLES = {
  fresh: '🆕 Yangi kinolar',
  top: "🔥 Eng ko'p ko'rilgan kinolar",
  saved: '⭐ Saqlangan kinolar',
};

const LIST_EMPTY = {
  fresh: "🆕 Hozircha kino yo'q.",
  top: "🔥 Hozircha kino yo'q.",
  saved: "⭐ Saqlanganlar ro'yxati bo'sh.\n\nKino ostidagi «⭐ Saqlash» tugmasini bossangiz, shu yerda paydo bo'ladi.",
};

async function renderUserList(kind, page, telegramId) {
  let total = 0;
  let items = [];

  if (kind === 'saved') {
    const user = await User.findOne({ telegramId }).select('favorites').lean();
    const ids = ((user && user.favorites) || []).map(String).reverse(); // oxirgi saqlangani birinchi
    const docs = await Movie.find({ _id: { $in: ids } }).lean();
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const all = ids.map((id) => byId.get(id)).filter(Boolean); // o'chirilgan kinolar tushib qoladi
    total = all.length;
    const safePage = Math.min(Math.max(page, 0), Math.max(0, Math.ceil(total / LIST_PER_PAGE) - 1));
    page = safePage;
    items = all.slice(page * LIST_PER_PAGE, (page + 1) * LIST_PER_PAGE);
  } else {
    total = await Movie.countDocuments({});
    const safePage = Math.min(Math.max(page, 0), Math.max(0, Math.ceil(total / LIST_PER_PAGE) - 1));
    page = safePage;
    const sort = kind === 'top' ? { views: -1, createdAt: -1 } : { createdAt: -1 };
    items = await Movie.find({}).sort(sort).skip(page * LIST_PER_PAGE).limit(LIST_PER_PAGE).lean();
  }

  if (total === 0 || items.length === 0) {
    return { text: LIST_EMPTY[kind], keyboard: null };
  }

  const totalPages = Math.ceil(total / LIST_PER_PAGE);
  const text = `<b>${LIST_TITLES[kind]}</b> (${total} ta, sahifa ${page + 1}/${totalPages})\n\nKerakli kinoni tanlang:`;

  const buttons = items.map((m, i) => {
    const name = shortLabel(movieName(m), 30);
    const label =
      kind === 'top'
        ? `${page * LIST_PER_PAGE + i + 1}. ${name} · 👁 ${m.views || 0}`
        : `🎬 ${name} · ${m.code}`;
    return [Markup.button.callback(label, `m_${m._id}`)];
  });

  const nav = [];
  if (page > 0) nav.push(Markup.button.callback('⬅️', `list_${kind}_${page - 1}`));
  if (page < totalPages - 1) nav.push(Markup.button.callback('➡️', `list_${kind}_${page + 1}`));
  if (nav.length) buttons.push(nav);

  return { text, keyboard: Markup.inlineKeyboard(buttons) };
}

async function showUserList(ctx, kind, page, edit) {
  const { text, keyboard } = await renderUserList(kind, page, ctx.from.id);
  const extra = { parse_mode: 'HTML', ...(keyboard || {}) };
  return edit ? editOrReply(ctx, text, extra) : ctx.reply(text, extra);
}

bot.action(/^list_(fresh|top|saved)_(\d+)$/, async (ctx) => {
  await answerCb(ctx);
  if (!(await requireSubscription(ctx))) return;
  await showUserList(ctx, ctx.match[1], Number(ctx.match[2]) || 0, true);
});

// ---------------------------------------------------------------------------
// Pastki menyu tugmalari (oddiy matndan OLDIN ro'yxatdan o'tishi kerak)
// ---------------------------------------------------------------------------
bot.hears(BTN.search, async (ctx) => {
  if (!(await requireSubscription(ctx))) return;
  return ctx.reply('🔍 Kino kodini yoki nomini yozib yuboring:', mainMenu);
});

bot.hears(BTN.top, async (ctx) => {
  if (!(await requireSubscription(ctx))) return;
  return showUserList(ctx, 'top', 0, false);
});

bot.hears(BTN.fresh, async (ctx) => {
  if (!(await requireSubscription(ctx))) return;
  return showUserList(ctx, 'fresh', 0, false);
});

bot.hears(BTN.saved, async (ctx) => {
  if (!(await requireSubscription(ctx))) return;
  return showUserList(ctx, 'saved', 0, false);
});

// ---------------------------------------------------------------------------
// Kino kodi yoki nomini qidirish (oddiy foydalanuvchi ham, admin ham)
// ---------------------------------------------------------------------------
bot.on('text', async (ctx) => {
  const query = ctx.message.text.trim();
  if (!query || query.startsWith('/')) return; // noma'lum buyruqlarni qidirmaymiz

  // Obuna bo'lmasa, yozgan so'rovi saqlanadi va "Tekshirish"dan keyin avtomatik bajariladi
  if (!(await requireSubscription(ctx, query.slice(0, 100)))) return;

  await handleQuery(ctx, query);
});

module.exports = bot;
