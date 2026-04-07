import mongoose from 'mongoose';
import crypto from 'crypto';

export type OTPType = 'email_verification' | 'phone_verification' | 'password_reset';

export interface IOTP extends mongoose.Document {
  identifier: string;   // lowercase email or phone
  type: OTPType;
  otpHash: string;
  expiresAt: Date;
  attempts: number;     // failed verify attempts (max 5)
  used: boolean;
  createdAt: Date;
}

const otpSchema = new mongoose.Schema<IOTP>(
  {
    identifier: { type: String, required: true, lowercase: true, trim: true },
    type: {
      type: String,
      enum: ['email_verification', 'phone_verification', 'password_reset'],
      required: true,
    },
    otpHash: { type: String, required: true },
    // TTL: MongoDB auto-deletes the document once expiresAt is reached
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    used: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// TTL index — auto-expire after expiresAt
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Lookup index for verifying OTPs
otpSchema.index({ identifier: 1, type: 1 });

/**
 * Generate a cryptographically random 6-digit OTP.
 */
export function generateOTP(): string {
  // Use crypto.randomInt for uniform distribution (no modulo bias)
  return crypto.randomInt(100000, 999999).toString();
}

/**
 * SHA-256 hash an OTP for safe storage.
 */
export function hashOTP(otp: string): string {
  return crypto.createHash('sha256').update(otp).digest('hex');
}

export const OTPModel = mongoose.model<IOTP>('OTP', otpSchema);
