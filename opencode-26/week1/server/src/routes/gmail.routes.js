import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
    initiateAuth,
    handleCallback,
    getStatus,
    disconnect,
    fetchEmails,
    parseEmailsEndpoint,
    saveSubscriptions,
} from '../controllers/gmail.controller.js';

const router = Router();

/**
 * Gmail OAuth Routes
 *
 * GET  /api/gmail/auth       - Get OAuth URL to start connection
 * GET  /api/gmail/callback   - Handle Google OAuth callback (OAuth state validates user)
 * GET  /api/gmail/status     - Check connection status
 * POST /api/gmail/disconnect - Remove Gmail connection
 * GET  /api/gmail/emails     - Fetch transactional emails
 * POST /api/gmail/parse      - Parse emails for subscription data
 * POST /api/gmail/save       - Save parsed emails as subscriptions
 */

// OAuth callback from Google (no auth middleware - CSRF state validates user)
router.get('/callback', handleCallback);

// All remaining Gmail endpoints require verified Clerk authentication
router.use(requireAuth);

router.get('/auth', initiateAuth);
router.get('/status', getStatus);
router.post('/disconnect', disconnect);
router.get('/emails', fetchEmails);
router.post('/parse', parseEmailsEndpoint);
router.post('/save', saveSubscriptions);

export default router;
