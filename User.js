const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  telegramId: {
    type: Number,
    required: true,
    unique: true, // unique o'zi indeks yaratadi (index: true bilan Mongoose "duplicate index" ogohlantirishini berardi)
  },
  status: {
    type: String,
    enum: ['active', 'blocked'],
    default: 'active',
  },
  joinedAt: {
    type: Date,
    default: Date.now,
  },
  // ⭐ Saqlangan (sevimli) kinolar
  favorites: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Movie' }],
    default: [],
  },
  // Obuna bo'lmagan paytda yozgan kodi/nomi — "Tekshirish"dan keyin avtomatik yuboriladi
  pendingQuery: {
    type: String,
    default: '',
  },
});

module.exports = mongoose.model('User', userSchema);
