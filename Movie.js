const mongoose = require('mongoose');

const movieSchema = new mongoose.Schema({
  code: {
    type: String,
    required: true,
    unique: true, // unique o'zi indeks yaratadi
    trim: true,
  },
  file_id: {
    type: String,
    required: true,
  },
  file_type: {
    type: String,
    enum: ['video', 'document'],
    default: 'video', // eski yozuvlar uchun ham to'g'ri ishlaydi
  },
  caption: {
    type: String,
    default: '',
  },
  views: {
    type: Number,
    default: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

module.exports = mongoose.model('Movie', movieSchema);
