const mongoose = require('mongoose');

// Panel orqali qo'shilgan adminlar. (.env dagi ADMIN_ID dagilar "asosiy adminlar" —
// ular bu yerda saqlanmaydi va panel orqali o'chirib bo'lmaydi.)
const adminSchema = new mongoose.Schema({
  telegramId: {
    type: Number,
    required: true,
    unique: true,
  },
  name: {
    type: String,
    default: '',
  },
  addedBy: {
    type: Number,
  },
  addedAt: {
    type: Date,
    default: Date.now,
  },
});

module.exports = mongoose.model('Admin', adminSchema);
