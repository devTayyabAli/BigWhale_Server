const mongoose = require('mongoose');
const {DEFAULT_STATUS}=require('../config/constants');
const { timeStamp } = require('console');

const withdrawalSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User', // Reference to the User model
    required: true,
  },
  amount: {
    type: Number,
    default: 0,
    required: true,
  },
  payoutPercentage: {
    type: Number,
    default: 50,
  },
  // "income" follows the 10 BW / 20% fee rules. "salary" is paid in full.
  kind: {
    type: String,
    enum: ["income", "salary", "plan_v3"],
    default: "income",
  },
  transactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction', // Reference to the Transaction model
  },
  status: {
    type: String,
    enum: [DEFAULT_STATUS.PENDING,DEFAULT_STATUS.ACTIVE, DEFAULT_STATUS.INACTIVE],                      
    default:  DEFAULT_STATUS.PENDING,
  },
  // ── 2X Fast-Track: how many direct-joining credits this withdrawal consumes.
  // Consumed only when the withdrawal is CONFIRMED (not at request time).
  requiredJoinings: {
    type: Number,
    default: 0,
  },
  fastTrackQuotaConsumedAt: {
    type: Date,
    default: null,
  },
  // Server-paid withdrawals: `amount` is what the user received; these hold the rest of the split.
  grossAmount: {
    type: Number,
    default: 0,
  },
  restakeAmount: {
    type: Number,
    default: 0,
  },
  // Plan V3: part of grossAmount sent to the salary pool (grossAmount − amount).
  salaryPoolAmount: {
    type: Number,
    default: 0,
  },
  restakeStatus: {
    type: String,
    enum: ["none", "submitted", "failed"],
    default: "none",
  },
},
{ 
  timestamps: true,
  // collection: 'withdrawals' 
}
);

const Withdrawal = mongoose.model('Withdrawal', withdrawalSchema);

module.exports = Withdrawal;
