import { Request, Response, NextFunction } from 'express';
import { User, requiresEmailVerification } from '../models/User';
import { verifyAccessToken, TokenError } from '../utils/tokens';

declare global {
  namespace Express {
    interface Request {
      user?: any;
      token?: string;
    }
  }
}

export const auth = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Extract token from Authorization header
    const authHeader = req.header('Authorization');
    const token = authHeader?.replace('Bearer ', '');

    if (!token || !authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'No authentication token provided',
        code: 'NO_TOKEN'
      });
    }

    // Verify JWT — only ACCESS tokens may authorize API routes.
    // Refresh and TOTP-challenge tokens are rejected here.
    let userId: string;
    try {
      userId = verifyAccessToken(token).userId;
    } catch (tokenError) {
      if (!(tokenError instanceof TokenError)) throw tokenError;
      if (tokenError.code === 'TOKEN_EXPIRED') {
        return res.status(401).json({
          error: 'Token expired',
          message: 'Your session has expired. Please login again.',
          code: 'TOKEN_EXPIRED'
        });
      }
      if (tokenError.code === 'INVALID_TOKEN_TYPE') {
        return res.status(401).json({
          error: 'Invalid token',
          message: 'This token cannot be used to access the API',
          code: 'INVALID_TOKEN_TYPE'
        });
      }
      return res.status(401).json({
        error: 'Invalid token',
        message: 'Authentication token is invalid',
        code: 'INVALID_TOKEN'
      });
    }

    // Find user
    const user = await User.findOne({ _id: userId });

    if (!user) {
      return res.status(401).json({
        error: 'User not found',
        message: 'User account no longer exists',
        code: 'USER_NOT_FOUND'
      });
    }

    // Check if account is active
    if (user.isActive === false) {
      return res.status(403).json({
        error: 'Account disabled',
        message: 'Your account has been disabled. Please contact the administrator.',
        code: 'ACCOUNT_DISABLED'
      });
    }

    // Unverified self-registered accounts may not use the API, even with a token issued
    // before login started enforcing verification.
    if (requiresEmailVerification(user)) {
      return res.status(403).json({
        error: 'Email not verified',
        message: 'Please verify your email address before continuing.',
        code: 'EMAIL_NOT_VERIFIED'
      });
    }

    // Attach user and token to request
    req.user = user;
    req.token = token;
    next();
  } catch (error: any) {
    console.error('Auth middleware error:', error);
    res.status(500).json({
      error: 'Authentication error',
      message: 'An error occurred during authentication',
      code: 'AUTH_ERROR'
    });
  }
};
