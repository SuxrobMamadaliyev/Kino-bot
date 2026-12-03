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
});

module.exports = mongoose.model('User', userSchema);
